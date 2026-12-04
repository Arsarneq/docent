# value-window.ps1: builds the value window, a test program of the suite's own.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File value-window.ps1 -Out <dir>\value-window.exe
#
# The program is one window (title "docent-e2e-value-window") with one text
# box that has the focus. F6 in the box starts a timer, and when it fires the
# window itself sets the box's text to "set by the window": a value change
# the program makes, a set time after a key. The time is the program's one
# argument, in milliseconds. It is a program of its own, with its own name
# and message loop, so the app records it like any other program and its
# window answers while the test waits. It closes itself after 60 s.

param([Parameter(Mandatory = $true)][string]$Out)

$ErrorActionPreference = 'Stop'
Add-Type -OutputAssembly $Out -OutputType WindowsApplication -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @"
using System;
using System.Windows.Forms;
public static class ValueWindow {
  [STAThread]
  public static void Main(string[] args) {
    int delay = int.Parse(args[0]);
    Form f = new Form();
    f.Text = "docent-e2e-value-window";
    f.Width = 500; f.Height = 180;
    TextBox t = new TextBox();
    t.Dock = DockStyle.Fill;
    f.Controls.Add(t);
    Timer set = new Timer();
    set.Interval = delay;
    set.Tick += delegate { set.Stop(); t.Text = "set by the window"; };
    t.KeyDown += delegate(object s, KeyEventArgs e) {
      if (e.KeyCode == Keys.F6) { e.Handled = true; set.Start(); }
    };
    Timer close = new Timer();
    close.Interval = 60000;
    close.Tick += delegate { f.Close(); };
    close.Start();
    f.Shown += delegate { f.Activate(); t.Focus(); };
    Application.Run(f);
  }
}
"@
