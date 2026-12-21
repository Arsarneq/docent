// The value listener (desktop capture DCP-1, DCP-18, docent#762).
//
// A field's own UI Automation value-change event can carry the field's value
// as of the change. The listener watches one field at a time, the field being
// typed into, and stamps each of its events with the number of the latest key
// of the field's window when the event came. It keeps the newest event of
// each stamp. The typing worker takes, for the key it handles a value change
// for, the value of the event stamped with that key, in place of a read: the
// program had then received no later key.
//
// Registering a watch and removing it can wait on the watched program, so they
// run on the listener's own thread, never on the hook or a worker, and a stop
// waits on neither. What an event leaves is decided by `carried_of` alone,
// which states the order. Nothing here writes a value to a log.
//
// Platform-agnostic: the platform's side of a watch is injected (`Registrar`),
// so the bounds are unit-tested without Windows.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

/// What a watched field's value-change event brought.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Carried {
    /// The field's value as of the change, whole.
    Value(String),
    /// The event's password answer read a password field; its value was not
    /// looked at.
    Password,
    /// The event brought no password answer; its value was not looked at.
    NoAnswer,
}

/// What an event's element answered when asked whether it is a password
/// field.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PasswordAnswer {
    /// It is one.
    Password,
    /// It is not one.
    NoPassword,
    /// No answer: the read failed, or the answer was not of the property's
    /// type.
    NoAnswer,
}

/// A value-change event of a watch, as the slot gives it for a key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CarriedValue {
    /// The watch it came through.
    pub watch: u64,
    /// The number of the latest key of the field's window when the event came
    /// (see [`super::worker_pool::KeyNumbers`]).
    pub stamp: u64,
    pub carried: Carried,
}

/// What is kept of one event, decided in this order: dropped, then password,
/// then value. An event of no current watch (`watched` false) is dropped
/// before anything of it is looked at. Then its password answer (`password`)
/// is asked: a password field keeps it as [`Carried::Password`], no answer as
/// [`Carried::NoAnswer`], its value never looked at. Only where the answer
/// reads no password field is its value (`text`) looked at: a text is kept
/// whole, and an event that carried none leaves
/// nothing.
pub fn carried_of(
    watched: bool,
    password: impl FnOnce() -> PasswordAnswer,
    text: impl FnOnce() -> Option<String>,
) -> Option<Carried> {
    if !watched {
        return None;
    }
    match password() {
        PasswordAnswer::NoPassword => text().map(Carried::Value),
        PasswordAnswer::Password => Some(Carried::Password),
        PasswordAnswer::NoAnswer => Some(Carried::NoAnswer),
    }
}

/// A field's identity as the platform reads it, to know the field again in a
/// later watch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FieldKey(Vec<i64>);

impl From<Vec<i64>> for FieldKey {
    fn from(parts: Vec<i64>) -> Self {
        Self(parts)
    }
}

/// The most events of one watch the slot holds. Past it, the event of the
/// lowest key is let go of first.
const KEPT_EVENTS: usize = 64;

/// The current watch and the events kept of it, shared by the listener, the
/// platform's event handler and the typing worker.
///
/// It holds at most 64 events (`KEPT_EVENTS`), each of one key of the current
/// watch, and nothing of an earlier watch. An event is let go of when a newer
/// event of its key comes, when a key above its own is asked for, when its own
/// key is given its value, when an event answers a password field, and when
/// the watch ends.
///
/// It also remembers, for the rest of the capture, every field an event of
/// its answered a password field for: a later watch of such a field gives
/// every key a password answer from its start (DCP-11). None is forgotten
/// before the capture stops, so the list grows by one per such field. A field
/// the platform could not name is not remembered.
#[derive(Debug, Default)]
pub struct Slot {
    current: AtomicU64,
    kept: Mutex<Kept>,
}

/// What the slot holds of the current watch. Its debug form shows no value.
#[derive(Default)]
struct Kept {
    /// The stamp of an event of the watch that answered a password field.
    /// From then on the watch holds no value.
    password: Option<u64>,
    /// For each key above `asked`, the newest event stamped with it: the
    /// value it carried, or `None` where it brought no password answer.
    by_key: BTreeMap<u64, Option<String>>,
    /// The field watched, where the platform named it.
    field: Option<FieldKey>,
    /// Whether the field was marked by an earlier watch when this one began.
    marked_before: bool,
    /// The fields an event answered a password field for. Kept across
    /// watches, until the capture stops.
    marked: Vec<FieldKey>,
    /// The highest key asked for, less one: no event at or below it is kept.
    /// An event of the key asked for that comes after it was asked for is
    /// kept, as the value of a later change of that key.
    asked: u64,
}

impl std::fmt::Debug for Kept {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Kept")
            .field("password", &self.password.is_some())
            .field("events", &self.by_key.len())
            .field("asked", &self.asked)
            .field("marked", &self.marked.len())
            .finish()
    }
}

impl Slot {
    /// Make `watch` the current one (`0`: none), letting go of the events kept
    /// of the watch before; the fields marked stay. The field it watches is
    /// `field`, where the platform named it: a field marked before gives every
    /// key a password answer from the start.
    pub fn begin_field(&self, watch: u64, field: Option<FieldKey>) {
        let mut kept = self.lock();
        self.current.store(watch, Ordering::SeqCst);
        let marked = std::mem::take(&mut kept.marked);
        let marked_before = field.as_ref().is_some_and(|field| marked.contains(field));
        *kept = Kept {
            password: marked_before.then_some(0),
            field,
            marked_before,
            marked,
            ..Kept::default()
        };
    }

    /// Make `watch` the current one (`0`: none) on a field the platform did
    /// not name, letting go of the events kept of the watch before; the fields
    /// marked stay.
    pub fn begin(&self, watch: u64) {
        self.begin_field(watch, None);
    }

    /// Whether `watch` is the current watch.
    pub fn is_current(&self, watch: u64) -> bool {
        watch != 0 && self.current.load(Ordering::SeqCst) == watch
    }

    /// Keep `carried`, an event of `watch` stamped `stamp`, where `watch` is
    /// still the current one: as the newest event of its key, or, for a
    /// password answer, in place of every value held.
    pub fn keep(&self, watch: u64, stamp: u64, carried: Carried) {
        let mut kept = self.lock();
        if !self.is_current(watch) {
            return;
        }
        let value = match carried {
            Carried::Password => {
                kept.password = Some(stamp);
                kept.by_key.clear();
                if let Some(field) = kept.field.clone() {
                    if !kept.marked.contains(&field) {
                        kept.marked.push(field);
                    }
                }
                return;
            }
            Carried::Value(value) => Some(value),
            Carried::NoAnswer => None,
        };
        if kept.password.is_some() || stamp <= kept.asked {
            return;
        }
        kept.by_key.insert(stamp, value);
        while kept.by_key.len() > KEPT_EVENTS {
            kept.by_key.pop_first();
        }
    }

    /// What `watch`, while it is the current watch, gives the key numbered
    /// `number`: a password answer, where an event of the watch answered a
    /// password field; otherwise the value of the newest event stamped
    /// `number`. The events below `number` are let go of, and the event
    /// given; an event stamped `number` that comes later is kept, and given
    /// at the next ask for `number`. A key numbered `0` is given no value.
    pub fn take(&self, watch: u64, number: u64) -> Option<CarriedValue> {
        let mut kept = self.lock();
        if !self.is_current(watch) {
            return None;
        }
        if let Some(stamp) = kept.password {
            return Some(CarriedValue {
                watch,
                stamp,
                carried: Carried::Password,
            });
        }
        if number == 0 {
            return None;
        }
        let from_number = kept.by_key.split_off(&number);
        kept.by_key = from_number;
        kept.asked = kept.asked.max(number - 1);
        let value = kept.by_key.get(&number).cloned().flatten()?;
        kept.by_key.remove(&number);
        Some(CarriedValue {
            watch,
            stamp: number,
            carried: Carried::Value(value),
        })
    }

    /// Whether `watch`, while it is the current watch, is on a field an event
    /// of an earlier watch answered a password field for. An answer of this
    /// watch's own events is not counted: it is given with the field's value
    /// change ([`Slot::take`]).
    pub fn marked_before(&self, watch: u64) -> bool {
        let kept = self.lock();
        self.is_current(watch) && kept.marked_before
    }

    /// The lock, also where a holder panicked: what it guards is whole at
    /// every point.
    fn lock(&self) -> MutexGuard<'_, Kept> {
        self.kept.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The platform's side of a watch, called on the listener's thread only.
pub trait Registrar {
    /// The field to watch, as the platform names it.
    type Field: Send + 'static;

    /// Watch `field`, typed into in window `window`, as watch `watch`: each of
    /// its value-change events goes to `slot` through [`carried_of`]. A field
    /// the platform cannot watch sends nothing, and its value is read.
    fn watch(&mut self, field: Self::Field, watch: u64, window: i64, slot: &Arc<Slot>);

    /// Stop watching the field last watched, if any.
    fn unwatch(&mut self);
}

enum Order<F> {
    Watch { watch: u64, window: i64, field: F },
    Unwatch,
    Stop,
}

/// The listener: its own thread, holding at most one watch.
pub struct ValueListener<F> {
    orders: Sender<Order<F>>,
    slot: Arc<Slot>,
    last: AtomicU64,
    stopped: AtomicBool,
}

impl<F: Send + 'static> ValueListener<F> {
    /// Start the listener's thread, named `name`, whose registrar `make`
    /// builds there. `None` where the thread could not be started; a
    /// registrar that could not be built watches nothing.
    pub fn start<R, M>(name: &str, make: M) -> Option<Self>
    where
        R: Registrar<Field = F>,
        M: FnOnce() -> Option<R> + Send + 'static,
    {
        let (orders, inbox) = mpsc::channel();
        let slot = Arc::new(Slot::default());
        let held = Arc::clone(&slot);
        std::thread::Builder::new()
            .name(name.to_string())
            .spawn(move || {
                if let Some(registrar) = make() {
                    listen(registrar, &inbox, &held);
                }
            })
            .ok()?;
        Some(Self {
            orders,
            slot,
            last: AtomicU64::new(0),
            stopped: AtomicBool::new(false),
        })
    }

    /// Watch `field`, typed into in window `window`, in place of the field
    /// watched before; `key` is the field's identity, where the platform could
    /// read one (see [`Slot::begin_field`]). Returns at once with the watch's
    /// number, never `0`.
    pub fn watch(&self, field: F, window: i64, key: Option<FieldKey>) -> u64 {
        let watch = self
            .last
            .fetch_add(1, Ordering::SeqCst)
            .wrapping_add(1)
            .max(1);
        self.slot.begin_field(watch, key);
        if self
            .orders
            .send(Order::Watch {
                watch,
                window,
                field,
            })
            .is_err()
        {
            self.slot.begin(0);
        }
        watch
    }

    /// Watch no field. Returns at once.
    pub fn unwatch(&self) {
        self.slot.begin(0);
        let _ = self.orders.send(Order::Unwatch);
    }

    /// What `watch`, while it is the current watch, gives the key numbered
    /// `number` (see [`Slot::take`]).
    pub fn take(&self, watch: u64, number: u64) -> Option<CarriedValue> {
        self.slot.take(watch, number)
    }

    /// Whether `watch` is on a field an earlier watch marked a password
    /// field's (see [`Slot::marked_before`]).
    pub fn marked_before(&self, watch: u64) -> bool {
        self.slot.marked_before(watch)
    }
}

impl<F> ValueListener<F> {
    /// Stop: nothing is kept from here on. Returns at once; the thread ends
    /// once the platform has let go of the watch it holds. A second stop, and
    /// the drop after a stop, send nothing.
    pub fn stop(&self) {
        self.slot.begin(0);
        if !self.stopped.swap(true, Ordering::SeqCst) {
            let _ = self.orders.send(Order::Stop);
        }
    }
}

impl<F> Drop for ValueListener<F> {
    fn drop(&mut self) {
        self.stop();
    }
}

/// The listener's thread: one order at a time. A watch already let go by the
/// time its order is taken (a later watch, an unwatch or a stop came first) is
/// not registered.
fn listen<R: Registrar>(mut registrar: R, inbox: &Receiver<Order<R::Field>>, slot: &Arc<Slot>) {
    while let Ok(order) = inbox.recv() {
        match order {
            Order::Watch {
                watch,
                window,
                field,
            } => {
                registrar.unwatch();
                if slot.is_current(watch) {
                    registrar.watch(field, watch, window, slot);
                }
            }
            Order::Unwatch => registrar.unwatch(),
            Order::Stop => break,
        }
    }
    registrar.unwatch();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::time::Duration;

    #[test]
    fn an_event_of_no_current_watch_is_dropped_before_anything_of_it_is_looked_at() {
        let asked = Cell::new(false);
        let read = Cell::new(false);
        let kept = carried_of(
            false,
            || {
                asked.set(true);
                PasswordAnswer::NoPassword
            },
            || {
                read.set(true);
                Some("typed".to_string())
            },
        );
        assert_eq!(kept, None);
        assert!(!asked.get(), "the password answer was asked");
        assert!(!read.get(), "the value was looked at");
    }

    #[test]
    fn a_password_answer_keeps_the_event_as_a_password_its_value_not_looked_at() {
        let read = Cell::new(false);
        let kept = carried_of(
            true,
            || PasswordAnswer::Password,
            || {
                read.set(true);
                Some("secret".to_string())
            },
        );
        assert_eq!(kept, Some(Carried::Password));
        assert!(!read.get(), "the value was looked at");
    }

    #[test]
    fn no_password_answer_keeps_the_event_as_unanswered_its_value_not_looked_at() {
        let read = Cell::new(false);
        let kept = carried_of(
            true,
            || PasswordAnswer::NoAnswer,
            || {
                read.set(true);
                Some("typed".to_string())
            },
        );
        assert_eq!(kept, Some(Carried::NoAnswer));
        assert!(!read.get(), "the value was looked at");
    }

    #[test]
    fn an_event_that_carried_no_text_leaves_nothing() {
        assert_eq!(
            carried_of(true, || PasswordAnswer::NoPassword, || None),
            None
        );
    }

    #[test]
    fn a_carried_text_is_carried_whole() {
        let long = "x".repeat(150);
        assert_eq!(
            carried_of(true, || PasswordAnswer::NoPassword, || Some(long.clone())),
            Some(Carried::Value(long))
        );
        assert_eq!(
            carried_of(
                true,
                || PasswordAnswer::NoPassword,
                || Some("ab".to_string())
            ),
            Some(Carried::Value("ab".to_string()))
        );
    }

    // The slot keeps, for each key of the current watch, the newest event
    // stamped with that key, and gives a key the event stamped with it.

    fn value(text: &str) -> Carried {
        Carried::Value(text.to_string())
    }

    /// What `slot` gives the key numbered `number` of `watch`.
    fn taken(slot: &Slot, watch: u64, number: u64) -> Option<Carried> {
        slot.take(watch, number).map(|kept| kept.carried)
    }

    /// A slot whose watch 1 holds the events `kept`, each a stamp and what
    /// the event brought, in the order received.
    fn holding(kept: &[(u64, Carried)]) -> Slot {
        let slot = Slot::default();
        slot.begin(1);
        for (stamp, carried) in kept {
            slot.keep(1, *stamp, carried.clone());
        }
        slot
    }

    #[test]
    fn each_key_is_given_the_event_stamped_with_it_while_later_keys_have_events_of_their_own() {
        let slot = holding(&[(1, value("a")), (2, value("ab")), (3, value("ab"))]);
        assert_eq!(taken(&slot, 1, 1), Some(value("a")));
        assert_eq!(taken(&slot, 1, 2), Some(value("ab")));
    }

    #[test]
    fn a_key_whose_event_came_after_the_next_key_is_given_nothing() {
        let slot = holding(&[(1, value("a")), (3, value("ab"))]);
        assert_eq!(taken(&slot, 1, 1), Some(value("a")));
        assert_eq!(taken(&slot, 1, 2), None);
        assert_eq!(taken(&slot, 1, 3), Some(value("ab")));
    }

    #[test]
    fn a_value_taken_for_a_key_lets_go_of_every_event_at_or_below_it() {
        let slot = holding(&[(1, value("a")), (2, value("ab"))]);
        assert_eq!(taken(&slot, 1, 2), Some(value("ab")));
        assert_eq!(
            taken(&slot, 1, 1),
            None,
            "an older event after a newer value"
        );
        slot.keep(1, 1, value("x"));
        assert_eq!(
            taken(&slot, 1, 1),
            None,
            "an event of a lower key, kept late"
        );
        assert_eq!(taken(&slot, 1, 2), None, "the value given, given again");
    }

    #[test]
    fn a_later_event_of_a_key_given_a_value_is_given_for_that_key() {
        let slot = holding(&[(1, value("a")), (2, value("ab"))]);
        assert_eq!(taken(&slot, 1, 2), Some(value("ab")));
        slot.keep(1, 2, value("abc"));
        assert_eq!(taken(&slot, 1, 2), Some(value("abc")));
    }

    #[test]
    fn the_newest_event_of_a_key_supersedes_the_one_before_it() {
        let slot = holding(&[(1, value("a")), (1, value("ab"))]);
        assert_eq!(taken(&slot, 1, 1), Some(value("ab")));
        let slot = holding(&[(1, value("a")), (1, Carried::NoAnswer)]);
        assert_eq!(taken(&slot, 1, 1), None, "the newest brought no value");
    }

    #[test]
    fn a_password_answer_that_is_not_the_newest_event_gives_every_key_a_password() {
        let slot = holding(&[(1, Carried::Password), (2, value("ab"))]);
        assert_eq!(taken(&slot, 1, 2), Some(Carried::Password));
        assert_eq!(taken(&slot, 1, 1), Some(Carried::Password));
        let slot = holding(&[(1, value("a")), (2, Carried::Password), (3, value("abc"))]);
        assert_eq!(taken(&slot, 1, 1), Some(Carried::Password));
        assert_eq!(taken(&slot, 1, 3), Some(Carried::Password));
    }

    #[test]
    fn an_event_with_no_password_answer_after_a_value_of_its_key_gives_that_key_nothing() {
        let slot = holding(&[(1, value("a")), (1, Carried::NoAnswer), (2, value("ab"))]);
        assert_eq!(taken(&slot, 1, 1), None);
        assert_eq!(taken(&slot, 1, 2), Some(value("ab")));
    }

    #[test]
    fn the_end_of_a_watch_lets_go_of_every_event_it_held() {
        let slot = holding(&[(1, value("a")), (2, value("ab")), (3, value("abc"))]);
        slot.begin(0);
        assert_eq!(taken(&slot, 1, 1), None);
        slot.begin(2);
        assert_eq!(taken(&slot, 1, 2), None);
        assert_eq!(taken(&slot, 2, 2), None);
        slot.keep(1, 3, value("abc"));
        assert_eq!(taken(&slot, 2, 3), None, "an event of the watch that ended");
    }

    /// The slot holds at most 64 events of a watch: past that, the event of
    /// the lowest key goes.
    #[test]
    fn the_slot_holds_at_most_64_events_and_lets_go_of_the_lowest_key_first() {
        let slot = Slot::default();
        slot.begin(1);
        for stamp in 1..=65u64 {
            slot.keep(1, stamp, value(&stamp.to_string()));
        }
        assert_eq!(taken(&slot, 1, 1), None, "past the bound");
        assert_eq!(taken(&slot, 1, 2), Some(value("2")));
        assert_eq!(taken(&slot, 1, 65), Some(value("65")));
    }

    // A password answer marks the field it came from for the rest of the
    // capture: a later watch of the same field gives every key a password
    // answer, also where its own events answer no password field (DCP-11).

    fn key(id: i64) -> Option<FieldKey> {
        Some(FieldKey::from(vec![1, id]))
    }

    #[test]
    fn a_password_answer_holds_for_a_later_watch_of_the_same_field() {
        let slot = Slot::default();
        slot.begin_field(1, key(7));
        slot.keep(1, 1, Carried::Password);
        slot.begin(0);
        slot.begin_field(2, key(7));
        slot.keep(2, 3, value("abc"));
        assert_eq!(taken(&slot, 2, 3), Some(Carried::Password));
        assert_eq!(
            taken(&slot, 2, 0),
            Some(Carried::Password),
            "a key not numbered"
        );
    }

    #[test]
    fn a_password_answer_marks_no_other_field() {
        let slot = Slot::default();
        slot.begin_field(1, key(7));
        slot.keep(1, 1, Carried::Password);
        slot.begin_field(2, key(8));
        slot.keep(2, 3, value("abc"));
        assert_eq!(taken(&slot, 2, 3), Some(value("abc")));
    }

    #[test]
    fn a_field_the_platform_cannot_name_carries_no_mark_to_a_later_watch() {
        let slot = Slot::default();
        slot.begin_field(1, None);
        slot.keep(1, 1, Carried::Password);
        slot.begin_field(2, None);
        slot.keep(2, 3, value("abc"));
        assert_eq!(taken(&slot, 2, 3), Some(value("abc")));
    }

    /// A password answer of a watch's own events marks the field for later
    /// watches only: the watch it came in gives it with the value change.
    #[test]
    fn an_answer_of_the_watch_itself_is_not_a_mark_from_before() {
        let slot = Slot::default();
        slot.begin_field(1, key(7));
        slot.keep(1, 1, Carried::Password);
        assert!(!slot.marked_before(1));
        assert_eq!(taken(&slot, 1, 2), Some(Carried::Password));
        slot.begin_field(2, key(7));
        assert!(slot.marked_before(2));
        slot.keep(2, 3, Carried::Password);
        assert!(slot.marked_before(2), "an answer in a marked field's watch");
    }

    /// The slot forgets no marked field before the capture stops.
    #[test]
    fn the_slot_remembers_every_marked_field_until_the_capture_stops() {
        let slot = Slot::default();
        for id in 1..=200i64 {
            slot.begin_field(id as u64, key(id));
            slot.keep(id as u64, 1, Carried::Password);
        }
        slot.begin_field(300, key(1));
        slot.keep(300, 1, value("a"));
        assert_eq!(taken(&slot, 300, 1), Some(Carried::Password));
        assert!(slot.marked_before(300));
    }

    #[test]
    fn a_marked_field_is_remembered_once_however_often_it_answers() {
        let slot = Slot::default();
        for watch in 1..=5u64 {
            slot.begin_field(watch, key(7));
            slot.keep(watch, 1, Carried::Password);
        }
        assert_eq!(
            format!("{slot:?}").matches("marked: 1").count(),
            1,
            "{slot:?}"
        );
    }

    /// What a stand-in platform was asked, in order.
    type Asked = Arc<Mutex<Vec<String>>>;

    /// A stand-in platform: it notes each watch and unwatch, and the thread
    /// each was asked on, and where `held` is given, the first watch waits
    /// until the test lets it go.
    struct Recorder {
        asked: Asked,
        threads: Asked,
        watching: Option<String>,
        held: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
    }

    /// The name of the thread this runs on.
    fn this_thread() -> String {
        std::thread::current().name().unwrap_or("").to_string()
    }

    impl Registrar for Recorder {
        type Field = String;

        fn watch(&mut self, field: String, watch: u64, _window: i64, _slot: &Arc<Slot>) {
            self.threads.lock().unwrap().push(this_thread());
            if let Some((entered, release)) = self.held.take() {
                let _ = entered.send(());
                let _ = release.recv();
            }
            self.asked
                .lock()
                .unwrap()
                .push(format!("watch {field} as {watch}"));
            self.watching = Some(field);
        }

        fn unwatch(&mut self) {
            self.threads.lock().unwrap().push(this_thread());
            if let Some(field) = self.watching.take() {
                self.asked.lock().unwrap().push(format!("unwatch {field}"));
            }
        }
    }

    fn asked_until(asked: &Asked, count: usize) -> Vec<String> {
        for _ in 0..200 {
            if asked.lock().unwrap().len() >= count {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        asked.lock().unwrap().clone()
    }

    #[test]
    fn a_new_watch_ends_the_last_and_lets_its_value_go() {
        let asked: Asked = Arc::default();
        let recorder = Recorder {
            asked: Arc::clone(&asked),
            threads: Arc::default(),
            watching: None,
            held: None,
        };
        let listener = ValueListener::start("test-value-listener", move || Some(recorder))
            .expect("the thread starts");
        let first = listener.watch("a".to_string(), 7, None);
        assert_eq!(asked_until(&asked, 1), vec![format!("watch a as {first}")]);
        listener
            .slot
            .keep(first, 3, Carried::Value("ab".to_string()));
        assert_eq!(
            listener.take(first, 3).map(|kept| kept.carried),
            Some(Carried::Value("ab".to_string()))
        );

        let second = listener.watch("b".to_string(), 7, None);
        assert_ne!(first, second);
        assert_eq!(
            listener.take(first, 3),
            None,
            "the last watch's value let go"
        );
        listener
            .slot
            .keep(first, 4, Carried::Value("abc".to_string()));
        assert_eq!(
            listener.take(second, 4),
            None,
            "nothing of the last watch kept"
        );
        assert_eq!(
            asked_until(&asked, 3),
            vec![
                format!("watch a as {first}"),
                "unwatch a".to_string(),
                format!("watch b as {second}"),
            ]
        );

        listener.unwatch();
        assert_eq!(
            asked_until(&asked, 4).last().map(String::as_str),
            Some("unwatch b")
        );
        listener.stop();
    }

    #[test]
    fn a_stop_does_not_wait_on_a_watch_the_platform_holds() {
        let (entered_tx, entered) = mpsc::channel();
        let (release, release_rx) = mpsc::channel();
        let recorder = Recorder {
            asked: Arc::default(),
            threads: Arc::default(),
            watching: None,
            held: Some((entered_tx, release_rx)),
        };
        let listener = ValueListener::start("test-value-listener", move || Some(recorder))
            .expect("the thread starts");
        let watch = listener.watch("a".to_string(), 7, None);
        entered
            .recv_timeout(Duration::from_secs(5))
            .expect("the platform was asked to watch");
        listener
            .slot
            .keep(watch, 1, Carried::Value("a".to_string()));

        let (stopped_tx, stopped) = mpsc::channel();
        let stopping = std::thread::spawn(move || {
            listener.stop();
            let after = listener.take(watch, 1);
            let _ = stopped_tx.send(after);
            listener
        });
        let after = stopped.recv_timeout(Duration::from_secs(2));
        let _ = release.send(());
        assert_eq!(
            after,
            Ok(None),
            "the stop returned while the platform held the watch, and keeps nothing"
        );
        drop(stopping.join());
    }

    /// The platform is asked to watch and to unwatch on the listener's own
    /// thread only, and while it holds a watch, a new watch, an unwatch and a
    /// stop each return at once on the caller's thread.
    #[test]
    fn the_platform_is_asked_on_the_listeners_thread_only_and_a_held_watch_holds_no_caller() {
        let (entered_tx, entered) = mpsc::channel();
        let (release, release_rx) = mpsc::channel();
        let asked: Asked = Arc::default();
        let threads: Asked = Arc::default();
        let recorder = Recorder {
            asked: Arc::clone(&asked),
            threads: Arc::clone(&threads),
            watching: None,
            held: Some((entered_tx, release_rx)),
        };
        let listener = ValueListener::start("test-value-listener", move || Some(recorder))
            .expect("the thread starts");
        listener.watch("a".to_string(), 7, None);
        entered
            .recv_timeout(Duration::from_secs(5))
            .expect("the platform was asked to watch");

        let (done_tx, done) = mpsc::channel();
        let caller = std::thread::Builder::new()
            .name("test-caller".to_string())
            .spawn(move || {
                listener.watch("b".to_string(), 7, None);
                listener.unwatch();
                listener.stop();
                let _ = done_tx.send(());
                listener
            })
            .expect("the caller starts");
        let returned = done.recv_timeout(Duration::from_secs(2));
        let _ = release.send(());
        assert_eq!(
            returned,
            Ok(()),
            "a watch, an unwatch and a stop returned while the platform held the watch"
        );
        drop(caller.join());
        let seen = asked_until(&asked, 2);
        assert!(!seen.is_empty(), "the platform was asked nothing");
        let threads = threads.lock().unwrap().clone();
        assert!(
            threads.iter().all(|name| name == "test-value-listener"),
            "asked on {threads:?}"
        );
    }
}
