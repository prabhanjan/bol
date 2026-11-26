# Watches the mouse controls Electron's global shortcuts cannot reach, so one of them can open the bar.
#
#   powershell -File mouse-hotkey.ps1 -Inputs tiltleft,tiltright [-ParentId 1234]
#
# Electron's globalShortcut is keyboard-only: there is no mouse accelerator to register. The thumb
# buttons and the wheel click are virtual keys, so GetAsyncKeyState could poll them the way
# dictation-hotkey.ps1 polls a key, but a tilt wheel is not a button at all. Windows sends it as
# WM_MOUSEHWHEEL, a delta with no down or up, which only a low-level mouse hook sees. One hook covers
# every one of them, so that is what this does.
#
# It never swallows anything: the hook always calls the next one, so scrolling, clicking and the thumb
# buttons keep working everywhere exactly as before. Bol listens; it does not intercept.
#
# Prints one line per trigger on stdout: the input's name. Ends when stdin closes.

param(
	# Which controls to watch, comma separated: tiltleft, tiltright, middle, back, forward.
	[Parameter(Mandatory = $true)][string]$Inputs,
	# Bol's own process id, watched so this is never left behind hooking the mouse for an app that has gone.
	[int]$ParentId = 0
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class BolMouseHook {
	[DllImport("user32.dll", SetLastError = true)]
	static extern IntPtr SetWindowsHookEx(int idHook, HookProc callback, IntPtr module, uint thread);
	[DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
	[DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr w, IntPtr l);
	[DllImport("user32.dll")] static extern bool PeekMessage(out MSG msg, IntPtr hwnd, uint min, uint max, uint remove);
	[DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG msg);
	[DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG msg);
	[DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);

	public delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);
	[StructLayout(LayoutKind.Sequential)] public struct MSG {
		public IntPtr hwnd; public uint message; public IntPtr w; public IntPtr l; public uint time;
		public int x; public int y;
	}
	[StructLayout(LayoutKind.Sequential)] struct MSLLHOOKSTRUCT {
		public int x; public int y; public uint mouseData; public uint flags; public uint time; public IntPtr extra;
	}

	const int WM_MBUTTONDOWN = 0x0207;
	const int WM_XBUTTONDOWN = 0x020B;
	const int WM_MOUSEHWHEEL = 0x020E;

	/// Names of the controls being watched; anything else is passed straight through untouched.
	public static string[] Wanted = new string[0];
	/// Triggers the loop has not printed yet. The hook callback must return fast, so it only queues.
	public static System.Collections.Generic.Queue<string> Fired = new System.Collections.Generic.Queue<string>();

	static IntPtr hook = IntPtr.Zero;
	static HookProc kept;   // the delegate must outlive the hook or the GC collects it mid-call

	static bool IsWanted(string name) {
		for (int i = 0; i < Wanted.Length; i++) if (Wanted[i] == name) return true;
		return false;
	}

	static IntPtr OnMouse(int code, IntPtr w, IntPtr l) {
		if (code >= 0) {
			int message = (int)w;
			if (message == WM_MOUSEHWHEEL || message == WM_XBUTTONDOWN || message == WM_MBUTTONDOWN) {
				MSLLHOOKSTRUCT data = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(l, typeof(MSLLHOOKSTRUCT));
				short high = (short)((data.mouseData >> 16) & 0xffff);
				string name = null;
				if (message == WM_MOUSEHWHEEL) name = high < 0 ? "tiltleft" : "tiltright";
				else if (message == WM_MBUTTONDOWN) name = "middle";
				else name = high == 1 ? "back" : "forward";   // XBUTTON1 is back, XBUTTON2 forward
				if (IsWanted(name)) lock (Fired) { Fired.Enqueue(name); }
			}
		}
		// Always, for every message: Bol listens to the mouse, it never takes an event away from an app.
		return CallNextHookEx(hook, code, w, l);
	}

	public static bool Start() {
		kept = new HookProc(OnMouse);
		hook = SetWindowsHookEx(14, kept, GetModuleHandle(null), 0);   // 14 = WH_MOUSE_LL
		return hook != IntPtr.Zero;
	}

	/// A low-level hook is delivered to the thread that installed it, and only while it pumps messages.
	public static void Pump() {
		MSG msg;
		while (PeekMessage(out msg, IntPtr.Zero, 0, 0, 1)) { TranslateMessage(ref msg); DispatchMessage(ref msg); }
	}

	public static string Next() {
		lock (Fired) { return Fired.Count == 0 ? null : Fired.Dequeue(); }
	}

	public static void Stop() { if (hook != IntPtr.Zero) UnhookWindowsHookEx(hook); }
}
'@

[BolMouseHook]::Wanted = $Inputs.Split(',') | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_ -ne '' }
if (-not [BolMouseHook]::Start()) {
	[Console]::Error.WriteLine('mouse-hotkey: could not install the low-level mouse hook')
	exit 1
}

# Reading stdin on another thread lets the watcher exit the moment Bol goes away, without being left
# running as an orphan with a hook installed.
$stdin = [Console]::OpenStandardInput()
$buffer = New-Object byte[] 1
$pending = $stdin.BeginRead($buffer, 0, 1, $null, $null)

$checks = 0
while ($true) {
	if ($pending.IsCompleted) {
		if ($stdin.EndRead($pending) -eq 0) { break }   # stdin closed: Bol has gone
		$pending = $stdin.BeginRead($buffer, 0, 1, $null, $null)
	}
	[BolMouseHook]::Pump()
	while ($true) {
		$fired = [BolMouseHook]::Next()
		if ($null -eq $fired) { break }
		[Console]::Out.WriteLine($fired)
		[Console]::Out.Flush()
	}
	if ($ParentId -ne 0) {
		$checks++
		if ($checks -ge 200) {
			$checks = 0
			if ($null -eq (Get-Process -Id $ParentId -ErrorAction SilentlyContinue)) { break }
		}
	}
	Start-Sleep -Milliseconds 10
}
[BolMouseHook]::Stop()
