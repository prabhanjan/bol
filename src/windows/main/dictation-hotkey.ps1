# Watches one key so Bol can tell holding it from tapping it.
#
#   powershell -File dictation-hotkey.ps1 -VirtualKey 163 [-IntervalMs 40]
#
# Electron's global shortcuts fire when a key goes down and say nothing about it coming back up, which is
# the half that matters for push-to-talk. Reading the key's live state is the simplest thing that does both
# without a keyboard hook and its message loop, and polling one key costs nothing worth measuring.
#
# Prints one word per transition on stdout: "down", "up", or "cancel" when another key was pressed during
# the hold, which means it was a keyboard shortcut rather than someone starting to talk. Ends when stdin
# closes.

param(
	[Parameter(Mandatory = $true)][int]$VirtualKey,
	[int]$IntervalMs = 40,
	# Bol's own process id. Watched as well as stdin, so this can never be left behind polling a key for
	# an app that has gone.
	[int]$ParentId = 0
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class BolKeyState {
	[DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);

	/// The high bit is set while the key is physically down. The low bit (pressed since last call) is
	/// deliberately ignored: holding, not tapping, is what Bol is watching for.
	public static bool IsDown(int key) {
		return (GetAsyncKeyState(key) & 0x8000) != 0;
	}

	/// Is any key other than the held one down? Holding Right Ctrl is how dictation starts, but it is also
	/// half of Right Ctrl+C, and that must not open the microphone. Modifiers are allowed through so that
	/// holding Shift (to say a capitalised name, say) does not abandon the dictation.
	public static bool IsAnyOtherKeyDown(int held) {
		for (int key = 0x08; key <= 0xFE; key++) {
			if (key == held) continue;
			if (key == 0x10 || key == 0x11 || key == 0x12) continue;              // generic shift/ctrl/alt
			if (key >= 0xA0 && key <= 0xA5) continue;                             // their left/right forms
			if (key == 0x14 || key == 0x90 || key == 0x91) continue;              // caps/num/scroll lock
			if (key >= 0x01 && key <= 0x06) continue;                             // mouse buttons
			if (IsDown(key)) return true;
		}
		return false;
	}
}
'@

# Reading stdin on another thread lets the watcher exit the moment Bol goes away, without waiting out an
# interval or being left running as an orphan.
$stdin = [Console]::OpenStandardInput()
$buffer = New-Object byte[] 1
$pending = $stdin.BeginRead($buffer, 0, 1, $null, $null)

$wasDown = [BolKeyState]::IsDown($VirtualKey)
$isCancelled = $false
$checks = 0
while ($true) {
	if ($pending.IsCompleted) {
		if ($stdin.EndRead($pending) -eq 0) { break }  # stdin closed: Bol has gone
		$pending = $stdin.BeginRead($buffer, 0, 1, $null, $null)
	}
	$isDown = [BolKeyState]::IsDown($VirtualKey)
	if ($isDown -ne $wasDown) {
		$wasDown = $isDown
		if ($isDown) {
			$isCancelled = $false
			[Console]::Out.WriteLine('down')
		}
		elseif (-not $isCancelled) {
			[Console]::Out.WriteLine('up')
		}
		[Console]::Out.Flush()
	}
	elseif ($isDown -and -not $isCancelled -and [BolKeyState]::IsAnyOtherKeyDown($VirtualKey)) {
		# A shortcut, not a sentence.
		$isCancelled = $true
		[Console]::Out.WriteLine('cancel')
		[Console]::Out.Flush()
	}
	if ($ParentId -ne 0) {
		$checks++
		if ($checks -ge 25) {
			$checks = 0
			if ($null -eq (Get-Process -Id $ParentId -ErrorAction SilentlyContinue)) { break }
		}
	}
	Start-Sleep -Milliseconds $IntervalMs
}
