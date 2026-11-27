# Bol's hands on Windows: the one process that actually moves the pointer and presses keys.
#
# Electron cannot synthesize input, and a native module would mean a build toolchain on every machine, so
# this does it through SendInput with P/Invoke. It stays running and takes one JSON request per line on
# stdin, answering one JSON line on stdout, the same shape of conversation the brain has with the host.
#
# Requests (from src/windows/main/control.ts), all coordinates in physical pixels of the virtual desktop:
#   {"id":"1","name":"metrics"}                            -> {"left","top","width","height"}
#   {"id":"1","name":"cursor"}                             -> {"x","y"}
#   {"id":"1","name":"foreground"}                         -> {"title","process","left","top","width","height"}
#   {"id":"1","name":"move","x":0,"y":0}
#   {"id":"1","name":"button","button":"left","press":"click","count":2,"x":0,"y":0,"modifiers":[17]}
#   {"id":"1","name":"scroll","x":0,"y":0,"horizontal":0,"vertical":-3,"modifiers":[]}
#   {"id":"1","name":"press","keys":[17,65],"repeat":1}    modifiers first, the key last
#   {"id":"1","name":"hold","keys":[16],"seconds":1.5}
#   {"id":"1","name":"text","text":"hello"}
#   {"id":"1","name":"launch","app":"notepad"}
# Every answer carries the request's id, and an "error" instead of a result when it did not work.

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class BolInput {
	[StructLayout(LayoutKind.Sequential)]
	public struct MouseInput {
		public int dx; public int dy; public uint mouseData; public uint flags; public uint time; public IntPtr extra;
	}

	[StructLayout(LayoutKind.Sequential)]
	public struct KeyboardInput {
		public ushort vk; public ushort scan; public uint flags; public uint time; public IntPtr extra;
	}

	// 64-bit layout: a 4-byte type, 4 bytes of padding, then the union.
	[StructLayout(LayoutKind.Explicit)]
	public struct Input {
		[FieldOffset(0)] public uint type;
		[FieldOffset(8)] public MouseInput mouse;
		[FieldOffset(8)] public KeyboardInput keyboard;
	}

	[StructLayout(LayoutKind.Sequential)]
	public struct Rect { public int left; public int top; public int right; public int bottom; }

	[StructLayout(LayoutKind.Sequential)]
	public struct Point { public int x; public int y; }

	[DllImport("user32.dll", SetLastError = true)]
	static extern uint SendInput(uint count, Input[] inputs, int size);
	[DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
	[DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
	[DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
	[DllImport("user32.dll")] static extern int GetWindowText(IntPtr window, StringBuilder text, int count);
	[DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
	[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
	[DllImport("user32.dll")] static extern bool SetProcessDPIAware();
	[DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);

	const uint MOUSE = 0, KEYBOARD = 1;
	const uint MOVE = 0x0001, ABSOLUTE = 0x8000, VIRTUALDESK = 0x4000, WHEEL = 0x0800, HWHEEL = 0x1000;
	const uint KEYUP = 0x0002, UNICODE = 0x0004, EXTENDED = 0x0001;

	public static void MakeDpiAware() { SetProcessDPIAware(); }

	public static int[] VirtualScreen() {
		return new int[] { GetSystemMetrics(76), GetSystemMetrics(77), GetSystemMetrics(78), GetSystemMetrics(79) };
	}

	public static int[] Cursor() {
		Point point; GetCursorPos(out point); return new int[] { point.x, point.y };
	}

	public static object[] Foreground() {
		IntPtr window = GetForegroundWindow();
		StringBuilder title = new StringBuilder(512);
		GetWindowText(window, title, title.Capacity);
		uint processId; GetWindowThreadProcessId(window, out processId);
		Rect rect; GetWindowRect(window, out rect);
		return new object[] {
			title.ToString(), (int)processId, rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top,
			window.ToInt64()
		};
	}

	/**
	 * Hand the keyboard back to a window. Windows only allows this from whichever process owns the
	 * foreground, so it has to be asked for while Bol is still in front -- not after its window is gone.
	 */
	public static bool Activate(long handle) {
		return SetForegroundWindow(new IntPtr(handle));
	}

	static void Send(Input[] inputs) {
		if (inputs.Length == 0) return;
		uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(Input)));
		if (sent != inputs.Length) {
			throw new Exception("Windows refused the input (error " + Marshal.GetLastWin32Error() + ")");
		}
	}

	static Input Mouse(uint flags, int dx, int dy, uint data) {
		Input input = new Input();
		input.type = MOUSE;
		input.mouse.flags = flags;
		input.mouse.dx = dx;
		input.mouse.dy = dy;
		input.mouse.mouseData = data;
		return input;
	}

	/// Absolute moves are normalized over the whole virtual desktop, not one screen.
	static Input MoveTo(int x, int y) {
		int[] screen = VirtualScreen();
		int width = screen[2] > 1 ? screen[2] - 1 : 1;
		int height = screen[3] > 1 ? screen[3] - 1 : 1;
		int nx = (int)Math.Round((double)(x - screen[0]) * 65535.0 / width);
		int ny = (int)Math.Round((double)(y - screen[1]) * 65535.0 / height);
		return Mouse(MOVE | ABSOLUTE | VIRTUALDESK, nx, ny, 0);
	}

	public static void Move(int x, int y) { Send(new Input[] { MoveTo(x, y) }); }

	static bool IsExtended(ushort vk) {
		return vk == 0x21 || vk == 0x22 || vk == 0x23 || vk == 0x24 || vk == 0x25 || vk == 0x26 || vk == 0x27
			|| vk == 0x28 || vk == 0x2d || vk == 0x2e || vk == 0x5b || vk == 0x5c || vk == 0x5d || vk == 0x90;
	}

	static Input Key(ushort vk, bool isUp) {
		Input input = new Input();
		input.type = KEYBOARD;
		input.keyboard.vk = vk;
		input.keyboard.flags = (isUp ? KEYUP : 0) | (IsExtended(vk) ? EXTENDED : 0);
		return input;
	}

	public static void Press(int[] keys, int repeat) {
		if (keys.Length == 0) return;
		System.Collections.Generic.List<Input> inputs = new System.Collections.Generic.List<Input>();
		for (int i = 0; i < keys.Length - 1; i++) inputs.Add(Key((ushort)keys[i], false));
		for (int round = 0; round < Math.Max(1, repeat); round++) {
			inputs.Add(Key((ushort)keys[keys.Length - 1], false));
			inputs.Add(Key((ushort)keys[keys.Length - 1], true));
		}
		for (int i = keys.Length - 2; i >= 0; i--) inputs.Add(Key((ushort)keys[i], true));
		Send(inputs.ToArray());
	}

	public static void KeysDown(int[] keys) {
		System.Collections.Generic.List<Input> inputs = new System.Collections.Generic.List<Input>();
		foreach (int key in keys) inputs.Add(Key((ushort)key, false));
		Send(inputs.ToArray());
	}

	public static void KeysUp(int[] keys) {
		System.Collections.Generic.List<Input> inputs = new System.Collections.Generic.List<Input>();
		for (int i = keys.Length - 1; i >= 0; i--) inputs.Add(Key((ushort)keys[i], true));
		Send(inputs.ToArray());
	}

	/// Types text as characters, so it does not depend on the keyboard layout. Newlines press Return.
	public static void Text(string text) {
		System.Collections.Generic.List<Input> inputs = new System.Collections.Generic.List<Input>();
		foreach (char character in text) {
			if (character == '\n') {
				inputs.Add(Key(0x0d, false));
				inputs.Add(Key(0x0d, true));
				continue;
			}
			if (character == '\r') continue;
			Input down = new Input();
			down.type = KEYBOARD;
			down.keyboard.scan = (ushort)character;
			down.keyboard.flags = UNICODE;
			Input up = down;
			up.keyboard.flags = UNICODE | KEYUP;
			inputs.Add(down);
			inputs.Add(up);
			// SendInput takes a bounded array; send in batches so long text cannot overflow it.
			if (inputs.Count >= 200) { Send(inputs.ToArray()); inputs.Clear(); }
		}
		Send(inputs.ToArray());
	}

	public static void Button(int x, int y, string button, string press, int count, int[] modifiers) {
		uint down = 0x0002, up = 0x0004;
		if (button == "right") { down = 0x0008; up = 0x0010; }
		else if (button == "middle") { down = 0x0020; up = 0x0040; }
		System.Collections.Generic.List<Input> inputs = new System.Collections.Generic.List<Input>();
		if (press != "up") inputs.Add(MoveTo(x, y));
		foreach (int modifier in modifiers) inputs.Add(Key((ushort)modifier, false));
		if (press == "down") inputs.Add(Mouse(down, 0, 0, 0));
		else if (press == "up") inputs.Add(Mouse(up, 0, 0, 0));
		else {
			for (int click = 0; click < Math.Max(1, count); click++) {
				inputs.Add(Mouse(down, 0, 0, 0));
				inputs.Add(Mouse(up, 0, 0, 0));
			}
		}
		for (int i = modifiers.Length - 1; i >= 0; i--) inputs.Add(Key((ushort)modifiers[i], true));
		Send(inputs.ToArray());
	}

	public static void Drag(int fromX, int fromY, int toX, int toY) {
		Send(new Input[] { MoveTo(fromX, fromY) });
		System.Threading.Thread.Sleep(60);
		Send(new Input[] { Mouse(0x0002, 0, 0, 0) });
		System.Threading.Thread.Sleep(60);
		// A few steps on the way: some apps only notice a drag that moves more than once.
		for (int step = 1; step <= 8; step++) {
			int x = fromX + (toX - fromX) * step / 8;
			int y = fromY + (toY - fromY) * step / 8;
			Send(new Input[] { MoveTo(x, y) });
			System.Threading.Thread.Sleep(20);
		}
		System.Threading.Thread.Sleep(60);
		Send(new Input[] { Mouse(0x0004, 0, 0, 0) });
	}

	public static void Scroll(int x, int y, int horizontal, int vertical, int[] modifiers) {
		System.Collections.Generic.List<Input> inputs = new System.Collections.Generic.List<Input>();
		inputs.Add(MoveTo(x, y));
		foreach (int modifier in modifiers) inputs.Add(Key((ushort)modifier, false));
		if (vertical != 0) inputs.Add(Mouse(WHEEL, 0, 0, unchecked((uint)(vertical * 120))));
		if (horizontal != 0) inputs.Add(Mouse(HWHEEL, 0, 0, unchecked((uint)(horizontal * 120))));
		for (int i = modifiers.Length - 1; i >= 0; i--) inputs.Add(Key((ushort)modifiers[i], true));
		Send(inputs.ToArray());
	}
}
'@

Add-Type -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;

/// Screenshots, taken here rather than in Electron so that a pixel in a picture and a pixel the pointer
/// can be moved to are the same pixel: both are physical pixels of the virtual desktop.
public static class BolScreen {
	public static int[] Capture(int left, int top, int width, int height, int maxEdge, string path, long quality) {
		using (Bitmap shot = new Bitmap(width, height, PixelFormat.Format32bppArgb)) {
			using (Graphics graphics = Graphics.FromImage(shot)) {
				graphics.CopyFromScreen(left, top, 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
			}
			double scale = 1.0;
			int longest = Math.Max(width, height);
			if (maxEdge > 0 && longest > maxEdge) scale = (double)maxEdge / (double)longest;
			int outWidth = Math.Max(1, (int)Math.Round(width * scale));
			int outHeight = Math.Max(1, (int)Math.Round(height * scale));
			using (Bitmap scaled = new Bitmap(outWidth, outHeight, PixelFormat.Format24bppRgb)) {
				using (Graphics graphics = Graphics.FromImage(scaled)) {
					graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
					graphics.DrawImage(shot, 0, 0, outWidth, outHeight);
				}
				ImageCodecInfo encoder = null;
				foreach (ImageCodecInfo codec in ImageCodecInfo.GetImageEncoders()) {
					if (codec.MimeType == "image/jpeg") encoder = codec;
				}
				EncoderParameters parameters = new EncoderParameters(1);
				parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
				scaled.Save(path, encoder, parameters);
			}
			return new int[] { outWidth, outHeight };
		}
	}
}
'@

[BolInput]::MakeDpiAware()

# Built as a real int[] and returned with a leading comma: PowerShell unrolls an array on the way out of a
# function, and an unrolled empty one arrives in C# as null, where every method here expects int[].
function Read-Numbers($value) {
	$numbers = New-Object System.Collections.Generic.List[int]
	if ($null -ne $value) {
		foreach ($item in @($value)) { $numbers.Add([int]$item) }
	}
	return , $numbers.ToArray()
}

function Invoke-Request($request) {
	switch ($request.name) {
		'metrics' {
			$screen = [BolInput]::VirtualScreen()
			return @{ left = $screen[0]; top = $screen[1]; width = $screen[2]; height = $screen[3] }
		}
		'cursor' {
			$point = [BolInput]::Cursor()
			return @{ x = $point[0]; y = $point[1] }
		}
		'foreground' {
			$info = [BolInput]::Foreground()
			$name = ''
			try { $name = (Get-Process -Id ([int]$info[1]) -ErrorAction Stop).ProcessName } catch { $name = '' }
			return @{
				title = [string]$info[0]; process = $name
				left = [int]$info[2]; top = [int]$info[3]; width = [int]$info[4]; height = [int]$info[5]
				window = [long]$info[6]
			}
		}
		'activate' {
			return @{ ok = [BolInput]::Activate([long]$request.window) }
		}
		'displays' {
			$screens = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
					@{
						name    = $_.DeviceName -replace '^\\\\\.\\', ''
						left    = $_.Bounds.Left; top = $_.Bounds.Top
						width   = $_.Bounds.Width; height = $_.Bounds.Height
						primary = [bool]$_.Primary
					}
				})
			return @{ displays = $screens }
		}
		'capture' {
			$maxEdge = if ($null -eq $request.maxEdge) { 0 } else { [int]$request.maxEdge }
			$quality = if ($null -eq $request.quality) { 70 } else { [int]$request.quality }
			$size = [BolScreen]::Capture([int]$request.left, [int]$request.top, [int]$request.width,
				[int]$request.height, $maxEdge, [string]$request.path, [long]$quality)
			return @{ width = $size[0]; height = $size[1] }
		}
		'move' { [BolInput]::Move([int]$request.x, [int]$request.y); return @{ ok = $true } }
		'button' {
			$count = if ($null -eq $request.count) { 1 } else { [int]$request.count }
			[BolInput]::Button([int]$request.x, [int]$request.y, [string]$request.button, [string]$request.press,
				$count, [int[]](Read-Numbers $request.modifiers))
			return @{ ok = $true }
		}
		'drag' {
			[BolInput]::Drag([int]$request.fromX, [int]$request.fromY, [int]$request.toX, [int]$request.toY)
			return @{ ok = $true }
		}
		'scroll' {
			[BolInput]::Scroll([int]$request.x, [int]$request.y, [int]$request.horizontal, [int]$request.vertical,
				[int[]](Read-Numbers $request.modifiers))
			return @{ ok = $true }
		}
		'press' {
			$repeat = if ($null -eq $request.repeat) { 1 } else { [int]$request.repeat }
			[BolInput]::Press([int[]](Read-Numbers $request.keys), $repeat)
			return @{ ok = $true }
		}
		'hold' {
			$keys = [int[]](Read-Numbers $request.keys)
			[BolInput]::KeysDown($keys)
			Start-Sleep -Milliseconds ([int]([double]$request.seconds * 1000))
			[BolInput]::KeysUp($keys)
			return @{ ok = $true }
		}
		'text' { [BolInput]::Text([string]$request.text); return @{ ok = $true } }
		'launch' {
			Start-Process -FilePath ([string]$request.app) -ErrorAction Stop
			return @{ ok = $true }
		}
		default { throw "unknown request '$($request.name)'" }
	}
}

while ($true) {
	$line = [Console]::In.ReadLine()
	if ($null -eq $line) { break }
	if ($line.Trim() -eq '') { continue }
	$id = ''
	try {
		$request = $line | ConvertFrom-Json
		$id = [string]$request.id
		$result = Invoke-Request $request
		$result['id'] = $id
		[Console]::Out.WriteLine(($result | ConvertTo-Json -Compress -Depth 5))
	} catch {
		$failure = @{ id = $id; error = $_.Exception.Message }
		[Console]::Out.WriteLine(($failure | ConvertTo-Json -Compress))
	}
}
