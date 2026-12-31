# Long-running helper: one JSON request per line in, one JSON answer per line out.
# Coordinates are pixels of the picture returned for the same window or screen.
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$stdin = New-Object IO.StreamReader([Console]::OpenStandardInput(), (New-Object Text.UTF8Encoding $false))
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes, WindowsBase, System.Runtime.WindowsRuntime
Add-Type -ReferencedAssemblies System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes, WindowsBase -TypeDefinition @'
using System; using System.Collections.Generic; using System.Drawing; using System.Drawing.Imaging; using System.Drawing.Drawing2D; using System.IO;
using System.Runtime.InteropServices; using System.Text; using System.Threading; using System.Windows.Automation;
public class Win { public long id; public int pid; public string title; public int x, y, w, h; public bool min, active; }
public class Item { public string r, type, name, value; public int x, y, w, h; public bool off; }
public static class T1 {
  delegate bool EnumProc(IntPtr h, IntPtr p);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct MI { public int dx, dy, data; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KI { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct U { [FieldOffset(0)] public MI mi; [FieldOffset(0)] public KI ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public U u; }
  [StructLayout(LayoutKind.Sequential)] struct PT { public int x, y; }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr p);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int hh, bool r);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(PT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint f);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint f);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint f);
  [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr m, int t, out uint x, out uint y);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] i, int size);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int n);
  public static void Init() { try { SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch {} try { SetThreadDpiAwarenessContext((IntPtr)(-4)); } catch {} }
  public static string Title(IntPtr h) { StringBuilder s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }
  public static List<Win> Windows() {
    List<Win> list = new List<Win>(); IntPtr front = GetForegroundWindow();
    EnumWindows(delegate(IntPtr h, IntPtr p) {
      if (!IsWindowVisible(h)) return true;
      string t = Title(h); if (t.Length == 0) return true;
      int cloaked; if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      RECT r; GetWindowRect(h, out r); bool min = IsIconic(h);
      if (!min && (r.R - r.L < 20 || r.B - r.T < 20)) return true;
      Win w = new Win(); w.id = h.ToInt64(); GetWindowThreadProcessId(h, out w.pid); w.title = t; w.x = r.L; w.y = r.T; w.w = r.R - r.L; w.h = r.B - r.T; w.min = min; w.active = h == front;
      list.Add(w); return true; }, IntPtr.Zero);
    return list;
  }
  public static IntPtr RootAt(int x, int y) { PT p; p.x = x; p.y = y; return GetAncestor(WindowFromPoint(p), 2); }
  public static bool Focus(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9);
    for (int i = 0; i < 6; i++) {
      if (GetForegroundWindow() == h) return true;
      Key(0x12, false); SetForegroundWindow(h); Key(0x12, true); // Windows only allows this after a key press.
      Thread.Sleep(80);
    }
    return GetForegroundWindow() == h;
  }
  // Programs without high-DPI support draw at their own smaller size; Windows only enlarges them on screen.
  static double Scale(IntPtr h) {
    try { uint own = GetDpiForWindow(h), mx, my; if (own > 0 && GetDpiForMonitor(MonitorFromWindow(h, 2), 0, out mx, out my) == 0 && mx > own) return (double)own / mx; } catch { }
    return 1.0;
  }
  static bool Print(Graphics g, IntPtr h) { IntPtr dc = g.GetHdc(); try { return PrintWindow(h, dc, 2); } finally { g.ReleaseHdc(dc); } }
  public static Bitmap Shot(IntPtr h, int x, int y, int w, int hh) {
    Bitmap b = new Bitmap(w, hh, PixelFormat.Format24bppRgb);
    using (Graphics g = Graphics.FromImage(b)) {
      double k = h == IntPtr.Zero ? 1.0 : Scale(h);
      if (k < 1.0) {
        using (Bitmap s = new Bitmap(Math.Max(1, (int)Math.Round(w * k)), Math.Max(1, (int)Math.Round(hh * k)), PixelFormat.Format24bppRgb)) {
          bool ok; using (Graphics q = Graphics.FromImage(s)) ok = Print(q, h);
          if (ok) { g.InterpolationMode = InterpolationMode.HighQualityBicubic; g.PixelOffsetMode = PixelOffsetMode.HighQuality; g.DrawImage(s, new Rectangle(0, 0, w, hh), new Rectangle(0, 0, s.Width, s.Height), GraphicsUnit.Pixel); return b; }
        }
      } else if (h != IntPtr.Zero && Print(g, h)) return b;
      g.CopyFromScreen(x, y, 0, 0, new Size(w, hh));
    }
    return b;
  }
  public static Bitmap Scale(Image b, double s) {
    int w = Math.Max(1, (int)Math.Round(b.Width * s)), h = Math.Max(1, (int)Math.Round(b.Height * s));
    Bitmap o = new Bitmap(w, h, PixelFormat.Format24bppRgb);
    using (Graphics g = Graphics.FromImage(o)) { g.Clear(Color.White); g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic; g.DrawImage(b, 0, 0, w, h); }
    return o;
  }
  public static string Jpeg(Bitmap b, long q) {
    ImageCodecInfo c = null; foreach (ImageCodecInfo i in ImageCodecInfo.GetImageEncoders()) if (i.MimeType == "image/jpeg") c = i;
    EncoderParameters p = new EncoderParameters(1); p.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, q);
    using (MemoryStream m = new MemoryStream()) { b.Save(m, c, p); return Convert.ToBase64String(m.ToArray()); }
  }
  static void Send(INPUT i) { SendInput(1, new INPUT[] { i }, Marshal.SizeOf(typeof(INPUT))); }
  static void Mouse(uint f, int data) { INPUT i = new INPUT(); i.type = 0; i.u.mi.flags = f; i.u.mi.data = data; Send(i); }
  public static void Key(int vk, bool up) {
    INPUT i = new INPUT(); i.type = 1; i.u.ki.vk = (ushort)vk;
    bool ext = vk >= 0x21 && vk <= 0x28 || vk == 0x2D || vk == 0x2E || vk == 0x5B;
    i.u.ki.flags = (up ? 2u : 0u) | (ext ? 1u : 0u); Send(i);
  }
  public static void Keys(int[] vks) { foreach (int k in vks) Key(k, false); Thread.Sleep(30); for (int i = vks.Length - 1; i >= 0; i--) Key(vks[i], true); }
  public static void Text(string s) {
    foreach (char c in s.Replace("\r\n", "\n")) {
      if (c == '\n') { Keys(new int[] { 0x0D }); } else if (c == '\t') { Keys(new int[] { 0x09 }); }
      else { INPUT i = new INPUT(); i.type = 1; i.u.ki.scan = c; i.u.ki.flags = 4; Send(i); i.u.ki.flags = 6; Send(i); }
      Thread.Sleep(4);
    }
  }
  public static void Click(int x, int y, string button, int count) {
    SetCursorPos(x, y); Thread.Sleep(40);
    uint d = button == "right" ? 8u : button == "middle" ? 0x20u : 2u;
    for (int i = 0; i < count; i++) { Mouse(d, 0); Thread.Sleep(25); Mouse(d * 2, 0); Thread.Sleep(60); }
  }
  public static void Drag(int x, int y, int x2, int y2) {
    SetCursorPos(x, y); Thread.Sleep(60); Mouse(2, 0); Thread.Sleep(80);
    for (int i = 1; i <= 24; i++) { SetCursorPos(x + (x2 - x) * i / 24, y + (y2 - y) * i / 24); Mouse(1, 0); Thread.Sleep(12); }
    Thread.Sleep(80); Mouse(4, 0);
  }
  public static void Wheel(int x, int y, int n, bool side) { SetCursorPos(x, y); Thread.Sleep(30); int step = n > 0 ? 120 : -120; for (int i = 0; i < Math.Abs(n); i++) { Mouse(side ? 0x1000u : 0x800u, step); Thread.Sleep(15); } }

  // ----- controls of a window, through Windows accessibility -----
  static Dictionary<string, AutomationElement> known = new Dictionary<string, AutomationElement>(); static int serial = 0;
  public static AutomationElement Get(string r) { AutomationElement e; return known.TryGetValue(r, out e) ? e : null; }
  public static List<Item> Tree(IntPtr h, string query, int max, bool english) {
    CacheRequest c = new CacheRequest(); c.TreeScope = TreeScope.Element | TreeScope.Descendants; c.TreeFilter = Automation.ControlViewCondition;
    foreach (AutomationProperty p in new AutomationProperty[] { AutomationElement.NameProperty, AutomationElement.ControlTypeProperty, AutomationElement.BoundingRectangleProperty, AutomationElement.IsEnabledProperty, AutomationElement.IsOffscreenProperty, AutomationElement.IsPasswordProperty, ValuePattern.ValueProperty, TogglePattern.ToggleStateProperty }) c.Add(p);
    c.Add(ValuePattern.Pattern); c.Add(TogglePattern.Pattern);
    AutomationElementCollection all;
    using (c.Activate()) all = AutomationElement.FromHandle(h).FindAll(TreeScope.Descendants, Automation.ControlViewCondition);
    if (known.Count > 4000) known.Clear();
    List<Item> list = new List<Item>();
    foreach (AutomationElement e in all) {
      if (list.Count >= max) break;
      string type = e.Cached.ControlType.ProgrammaticName.Replace("ControlType.", ""), name = e.Cached.Name ?? "", value = null; object o;
      if (e.TryGetCachedPattern(ValuePattern.Pattern, out o)) value = e.Cached.IsPassword ? (english ? "(password)" : "（密码框）") : ((ValuePattern)o).Cached.Value;
      if (e.TryGetCachedPattern(TogglePattern.Pattern, out o)) value = ((TogglePattern)o).Cached.ToggleState == ToggleState.On ? (english ? "checked" : "已选中") : (english ? "unchecked" : "未选中");
      System.Windows.Rect b = e.Cached.BoundingRectangle;
      if (e.Cached.IsOffscreen || b.IsEmpty || b.Width < 1) continue;
      if (name.Length == 0 && String.IsNullOrEmpty(value) && (type == "Pane" || type == "Group" || type == "Custom" || type == "Image" || type == "Text" || type == "Separator" || type == "Thumb")) continue;
      if (query.Length > 0 && (name + " " + value + " " + type).IndexOf(query, StringComparison.OrdinalIgnoreCase) < 0) continue;
      Item i = new Item(); i.r = "e" + (++serial); known[i.r] = e; i.type = type; i.name = name; i.value = value; i.off = !e.Cached.IsEnabled;
      i.x = (int)b.X; i.y = (int)b.Y; i.w = (int)b.Width; i.h = (int)b.Height; list.Add(i);
    }
    return list;
  }
  public static IntPtr Owner(AutomationElement e) {
    TreeWalker w = TreeWalker.ControlViewWalker;
    while (e != null) { int h = e.Current.NativeWindowHandle; if (h != 0) return GetAncestor((IntPtr)h, 2); e = w.GetParent(e); }
    return IntPtr.Zero;
  }
  /// Uses the control's own action, which needs no mouse. False means a real click is needed.
  public static bool Act(AutomationElement e) {
    object o; ThreadStart run = null;
    if (e.TryGetCurrentPattern(InvokePattern.Pattern, out o)) { InvokePattern p = (InvokePattern)o; run = delegate { try { p.Invoke(); } catch {} }; }
    else if (e.TryGetCurrentPattern(TogglePattern.Pattern, out o)) ((TogglePattern)o).Toggle();
    else if (e.TryGetCurrentPattern(SelectionItemPattern.Pattern, out o)) ((SelectionItemPattern)o).Select();
    else if (e.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out o)) { ExpandCollapsePattern p = (ExpandCollapsePattern)o; if (p.Current.ExpandCollapseState == ExpandCollapseState.Collapsed) p.Expand(); else p.Collapse(); }
    else return false;
    if (run != null) { Thread t = new Thread(run); t.IsBackground = true; t.Start(); t.Join(2500); } // A click that opens a dialog may not return.
    return true;
  }
  public static bool SetValue(AutomationElement e, string s) {
    object o; if (!e.TryGetCurrentPattern(ValuePattern.Pattern, out o) || ((ValuePattern)o).Current.IsReadOnly) return false;
    ((ValuePattern)o).SetValue(s); return true;
  }

  // ----- find a small picture inside a big one -----
  static float[] Gray(Bitmap b) {
    BitmapData d = b.LockBits(new Rectangle(0, 0, b.Width, b.Height), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
    byte[] raw = new byte[d.Stride * b.Height]; Marshal.Copy(d.Scan0, raw, 0, raw.Length); b.UnlockBits(d);
    float[] g = new float[b.Width * b.Height];
    for (int y = 0; y < b.Height; y++) for (int x = 0; x < b.Width; x++) { int i = y * d.Stride + x * 3; g[y * b.Width + x] = raw[i] * .114f + raw[i + 1] * .587f + raw[i + 2] * .299f; }
    return g;
  }
  static double Score(float[] a, int aw, int ox, int oy, float[] t, int tw, int th, double mean, double dev) {
    double sa = 0, saa = 0, sat = 0; int n = tw * th;
    for (int y = 0; y < th; y++) { int i = (oy + y) * aw + ox, j = y * tw; for (int x = 0; x < tw; x++) { double v = a[i + x]; sa += v; saa += v * v; sat += v * t[j + x]; } }
    double da = saa - sa * sa / n; if (da < 1) return dev < 1 && Math.Abs(sa / n - mean) < 4 ? 1 : 0;
    return dev < 1 ? 0 : (sat - sa * mean) / Math.Sqrt(da * dev);
  }
  static double[] Stat(float[] t) { double s = 0, q = 0; foreach (float v in t) { s += v; q += v * v; } return new double[] { s / t.Length, q - s * s / t.Length }; }
  public static List<double[]> Find(Bitmap big, Bitmap small, double min) {
    List<double[]> hits = new List<double[]>(); if (small.Width > big.Width || small.Height > big.Height) return hits;
    int f = Math.Max(1, Math.Min(8, Math.Min(small.Width, small.Height) / 10));
    List<double[]> rough = new List<double[]>();
    using (Bitmap cb = Scale(big, 1.0 / f)) using (Bitmap cs = Scale(small, 1.0 / f)) {
      float[] a = Gray(cb), t = Gray(cs); double[] st = Stat(t);
      for (int y = 0; y + cs.Height <= cb.Height; y++) for (int x = 0; x + cs.Width <= cb.Width; x++) { double v = Score(a, cb.Width, x, y, t, cs.Width, cs.Height, st[0], st[1]); if (v > min - .3) rough.Add(new double[] { v, x * f, y * f }); }
    }
    rough.Sort(delegate(double[] p, double[] q) { return q[0].CompareTo(p[0]); });
    float[] A = Gray(big), T = Gray(small); double[] S = Stat(T); int tried = 0;
    foreach (double[] r in rough) {
      if (tried >= 40 || hits.Count >= 10) break;
      bool near = false; foreach (double[] k in hits) if (Math.Abs(k[1] - r[1]) < small.Width / 2 + 1 && Math.Abs(k[2] - r[2]) < small.Height / 2 + 1) near = true;
      if (near) continue; tried++;
      double[] best = new double[] { -1, 0, 0 };
      for (int y = Math.Max(0, (int)r[2] - f - 1); y <= Math.Min(big.Height - small.Height, (int)r[2] + f + 1); y++) for (int x = Math.Max(0, (int)r[1] - f - 1); x <= Math.Min(big.Width - small.Width, (int)r[1] + f + 1); x++) { double v = Score(A, big.Width, x, y, T, small.Width, small.Height, S[0], S[1]); if (v > best[0]) best = new double[] { v, x, y }; }
      if (best[0] >= min) hits.Add(best);
    }
    return hits;
  }
}
'@
[T1]::Init()
$MAX = 1600
$VK = @{ ctrl=0x11; control=0x11; alt=0x12; shift=0x10; win=0x5B; enter=0x0D; return=0x0D; esc=0x1B; escape=0x1B; tab=9; space=0x20; backspace=8; delete=0x2E; del=0x2E; insert=0x2D; home=0x24; end=0x23; pageup=0x21; pagedown=0x22; left=0x25; up=0x26; right=0x27; down=0x28; ';'=0xBA; '='=0xBB; ','=0xBC; '-'=0xBD; '.'=0xBE; '/'=0xBF; '`'=0xC0; '['=0xDB; '\'=0xDC; ']'=0xDD; "'"=0xDE }
1..12 | ForEach-Object { $VK["f$_"] = 0x6F + $_ }

# ToolOne's own windows ask the user for permission, so they are off limits.
function Get-ToolOneMessage([string]$Chinese, [string]$English) {
  if ($req.english) { return $English }
  return $Chinese
}
function Test-Own($h) { [T1]::Title($h) -match 'ToolOne( ·| 控制面板|$)' }
function Assert-Free($h) { if (Test-Own $h) { throw (Get-ToolOneMessage '不能操作 ToolOne 自己的窗口。' 'Cannot operate ToolOne windows.') } }
function Get-Target($a) {
  if ($a.window) {
    $h = [IntPtr][long]$a.window
    if (-not [T1]::IsWindow($h)) { throw (Get-ToolOneMessage '这个窗口已经不存在，请重新列出窗口。' 'Window closed. List windows again.') }
    Assert-Free $h
    if ([T1]::IsIconic($h)) { [void][T1]::ShowWindow($h, 4); Start-Sleep -Milliseconds 250 }
    $r = New-Object T1+RECT; [void][T1]::GetWindowRect($h, [ref]$r)
    $t = @{ h=$h; x=$r.L; y=$r.T; w=$r.R - $r.L; hh=$r.B - $r.T }
  } else {
    $all = @([Windows.Forms.Screen]::AllScreens | Sort-Object { -not $_.Primary })
    $n = [int]$a.screen; if ($n -lt 1) { $n = 1 }
    if ($n -gt $all.Count) { throw (Get-ToolOneMessage "只有 $($all.Count) 个屏幕。" "Only $($all.Count) screens available.") }
    $b = $all[$n - 1].Bounds; $t = @{ h=[IntPtr]::Zero; x=$b.X; y=$b.Y; w=$b.Width; hh=$b.Height }
  }
  $t.s = [Math]::Min(1.0, $MAX / [Math]::Max($t.w, $t.hh)); $t
}
function Get-Shot($t) {
  $b = [T1]::Shot($t.h, $t.x, $t.y, $t.w, $t.hh)
  if ($t.h -eq [IntPtr]::Zero) { # Cover ToolOne windows: they can show a pairing code.
    $g = [Drawing.Graphics]::FromImage($b)
    foreach ($w in [T1]::Windows()) { if (-not $w.min -and (Test-Own ([IntPtr]$w.id))) { $g.FillRectangle([Drawing.Brushes]::Black, $w.x - $t.x, $w.y - $t.y, $w.w, $w.h) } }
    $g.Dispose()
  }
  $b
}
function To-Screen($t, $x, $y) {
  $px = [int]($t.x + $x / $t.s); $py = [int]($t.y + $y / $t.s)
  if ($px -lt $t.x -or $py -lt $t.y -or $px -gt $t.x + $t.w -or $py -gt $t.y + $t.hh) { throw (Get-ToolOneMessage '坐标超出了窗口或屏幕。' 'Coordinates outside the window or screen.') }
  $px; $py
}
function Set-Front($t) { if ($t.h -ne [IntPtr]::Zero -and -not [T1]::Focus($t.h)) { throw (Get-ToolOneMessage '无法把这个窗口切到最前面，可能被系统或其他程序占用。' 'Could not bring the window to the foreground.') } }
# The point must really belong to the window, not to something lying on top of it.
function Assert-Point($t, $x, $y) {
  $r = [T1]::RootAt($x, $y); Assert-Free $r
  if ($t.h -ne [IntPtr]::Zero -and $r -ne $t.h) {
    $p1 = 0; $p2 = 0; [void][T1]::GetWindowThreadProcessId($r, [ref]$p1); [void][T1]::GetWindowThreadProcessId($t.h, [ref]$p2)
    if ($p1 -ne $p2) { throw (Get-ToolOneMessage "这个位置被另一个窗口挡住了：$([T1]::Title($r))" "Another window covers this location: $([T1]::Title($r))") }
  }
}
$asTask = @([WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 })
$asOp = @($asTask | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
$asAct = @($asTask | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' })[0]
function Wait-Op($op, $type) { $k = $asOp.MakeGenericMethod($type).Invoke($null, @($op)); [void]$k.Wait(25000); $k.Result }
function Get-Text($bmp) {
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]; $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType=WindowsRuntime]; $null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
  if (-not $script:ocr) { $script:ocr = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
  if (-not $script:ocr) { throw (Get-ToolOneMessage 'Windows 没有安装文字识别语言包。可在 Windows 设置 → 时间和语言 → 语言里添加。' 'Install an OCR language pack in Windows language settings.') }
  # Small interface text is read far better at twice the size.
  $k = [Math]::Min(2.0, [Windows.Media.Ocr.OcrEngine]::MaxImageDimension / [Math]::Max($bmp.Width, $bmp.Height)); if ([Math]::Max($bmp.Width, $bmp.Height) -gt 2600) { $k = [Math]::Min(1.0, $k) }
  $big = [T1]::Scale($bmp, $k); $ms = New-Object IO.MemoryStream; $big.Save($ms, [Drawing.Imaging.ImageFormat]::Bmp); $big.Dispose()
  $ras = [IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($ms)
  $dec = Wait-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $soft = Wait-Op ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $res = Wait-Op ($script:ocr.RecognizeAsync($soft)) ([Windows.Media.Ocr.OcrResult]); $ms.Dispose()
  foreach ($l in $res.Lines) {
    $x1 = 1e9; $y1 = 1e9; $x2 = 0.0; $y2 = 0.0; $words = @()
    foreach ($w in $l.Words) { $b = $w.BoundingRect; $x1 = [Math]::Min($x1, $b.X); $y1 = [Math]::Min($y1, $b.Y); $x2 = [Math]::Max($x2, $b.X + $b.Width); $y2 = [Math]::Max($y2, $b.Y + $b.Height); $words += @{ t=$w.Text; x=($b.X + $b.Width / 2) / $k; y=($b.Y + $b.Height / 2) / $k } }
    @{ t=($l.Text -replace '(?<=[\u2e80-\u9fff\uff00-\uffef]) (?=[\u2e80-\u9fff\uff00-\uffef])', ''); x=($x1 + $x2) / 2 / $k; y=($y1 + $y2) / 2 / $k; words=$words }
  }
}
function Invoke-Request($a) {
  switch ($a.do) {
    'ping' { return @{ ok=1 } }
    'windows' {
      $names = @{}; Get-Process | ForEach-Object { $names[$_.Id] = $_.ProcessName }
      return @{ list=@([T1]::Windows() | ForEach-Object { @{ id=$_.id; pid=$_.pid; app=$names[$_.pid]; title=$_.title; w=$_.w; h=$_.h; min=$_.min; active=$_.active; own=[bool](Test-Own ([IntPtr]$_.id)) } }); screens=@([Windows.Forms.Screen]::AllScreens | Sort-Object { -not $_.Primary } | ForEach-Object { "$($_.Bounds.Width)x$($_.Bounds.Height)" }) }
    }
    'screenshot' {
      $t = Get-Target $a; $b = Get-Shot $t; $o = [T1]::Scale($b, $t.s); $b.Dispose()
      $r = @{ w=$o.Width; h=$o.Height; data=[T1]::Jpeg($o, 80) }; $o.Dispose(); return $r
    }
    'controls' {
      if (-not $a.window) { throw (Get-ToolOneMessage '需要 window。' 'window is required.') }
      $t = Get-Target $a
      return @{ list=@([T1]::Tree($t.h, [string]$a.query, 300, [bool]$a.english) | ForEach-Object { @{ r=$_.r; type=$_.type; name=$_.name; value=$_.value; off=$_.off; x=[int](($_.x + $_.w / 2 - $t.x) * $t.s); y=[int](($_.y + $_.h / 2 - $t.y) * $t.s) } }) }
    }
    'focus' { $t = Get-Target $a; Set-Front $t; return @{ ok=1 } }
    { $_ -in 'click', 'set_text' } {
      if ($a.ref) {
        $e = [T1]::Get($a.ref); if (-not $e) { throw (Get-ToolOneMessage '这个控件编号已失效，请重新用 controls 查看。' 'Control reference expired. Run controls again.') }
        try { $o = [T1]::Owner($e) } catch { throw (Get-ToolOneMessage '这个控件已经不存在，请重新用 controls 查看。' 'Control no longer exists. Run controls again.') }
        Assert-Free $o
        if ($a.do -eq 'set_text' -and [T1]::SetValue($e, [string]$a.text)) { return @{ how=(Get-ToolOneMessage '直接填入' 'direct input') } }
        if ($a.do -eq 'click' -and $a.button -eq 'left' -and $a.count -eq 1 -and [T1]::Act($e)) { return @{ how=(Get-ToolOneMessage '控件自带动作，没有移动鼠标' 'native control action without moving the pointer') } }
        $b = $e.Current.BoundingRectangle; $t = @{ h=$o }; Set-Front $t; $p = @([int]($b.X + $b.Width / 2), [int]($b.Y + $b.Height / 2))
      } else {
        if ($null -eq $a.x -or $null -eq $a.y) { throw (Get-ToolOneMessage '需要 ref，或 x 和 y。' 'Provide ref or both x and y.') }
        $t = Get-Target $a; Set-Front $t; $p = To-Screen $t $a.x $a.y
      }
      Assert-Point $t $p[0] $p[1]
      [T1]::Click($p[0], $p[1], [string]$a.button, [int]$a.count)
      if ($a.do -eq 'set_text') { Start-Sleep -Milliseconds 120; Assert-Free ([T1]::GetForegroundWindow()); [T1]::Keys(@(0x11, 0x41)); [T1]::Text([string]$a.text) }
      return @{ how=(Get-ToolOneMessage '鼠标' 'mouse') }
    }
    { $_ -in 'type', 'key' } {
      if (-not $a.window) { throw (Get-ToolOneMessage '需要 window，避免打到别的程序里。' 'Provide window to avoid typing into another application.') }
      $t = Get-Target $a; Set-Front $t
      if ($a.do -eq 'type') { [T1]::Text([string]$a.text); return @{ ok=1 } }
      foreach ($combo in ([string]$a.keys).ToLower() -split '\s+') {
        $codes = @(foreach ($k in ($combo -split '\+(?!$)')) { if ($VK.ContainsKey($k)) { $VK[$k] } elseif ($k -match '^[a-z0-9]$') { [int][char]$k.ToUpper() } else { throw (Get-ToolOneMessage "不认识的按键：$k" "Unknown key: $k") } })
        if ($codes -contains 0x5B) { throw (Get-ToolOneMessage '不支持 Win 键组合。' 'Windows key combinations are unsupported.') }
        if ([T1]::GetForegroundWindow() -ne $t.h) { Assert-Free ([T1]::GetForegroundWindow()) }
        [T1]::Keys($codes); Start-Sleep -Milliseconds 60
      }
      return @{ ok=1 }
    }
    'scroll' {
      $t = Get-Target $a; Set-Front $t
      if ($null -eq $a.x) { $p = @([int]($t.x + $t.w / 2), [int]($t.y + $t.hh / 2)) } else { $p = To-Screen $t $a.x $a.y }
      Assert-Point $t $p[0] $p[1]; [T1]::Wheel($p[0], $p[1], [int]$a.amount, [bool]$a.sideways); return @{ ok=1 }
    }
    'drag' {
      $t = Get-Target $a; Set-Front $t; $p = To-Screen $t $a.x $a.y; $q = To-Screen $t $a.to_x $a.to_y
      Assert-Point $t $p[0] $p[1]; Assert-Point $t $q[0] $q[1]; [T1]::Drag($p[0], $p[1], $q[0], $q[1]); return @{ ok=1 }
    }
    'read_text' {
      if ($a.file) { $b = New-Object Drawing.Bitmap $a.file; $s = 1 } else { $t = Get-Target $a; $b = Get-Shot $t; $s = $t.s }
      $l = @(Get-Text $b | ForEach-Object { @{ t=$_.t; x=[int]($_.x * $s); y=[int]($_.y * $s); words=@($_.words | ForEach-Object { @{ t=$_.t; x=[int]($_.x * $s); y=[int]($_.y * $s) } }) } }); $b.Dispose(); return @{ list=$l }
    }
    'find_image' {
      $t = Get-Target $a; $b = Get-Shot $t; $k = New-Object Drawing.Bitmap $a.file; $k2 = [T1]::Scale($k, 1); $k.Dispose()
      $l = @([T1]::Find($b, $k2, [double]$a.min) | ForEach-Object { @{ score=[Math]::Round($_[0], 3); x=[int](($_[1] + $k2.Width / 2) * $t.s); y=[int](($_[2] + $k2.Height / 2) * $t.s) } }); $b.Dispose(); $k2.Dispose(); return @{ list=$l }
    }
    'window' {
      $t = Get-Target $a
      switch ($a.state) { 'minimize' { [void][T1]::ShowWindow($t.h, 6) } 'maximize' { [void][T1]::ShowWindow($t.h, 3) } 'restore' { [void][T1]::ShowWindow($t.h, 9) } 'close' { [void][T1]::PostMessage($t.h, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) }
        'move' { [void][T1]::ShowWindow($t.h, 9); [void][T1]::MoveWindow($t.h, [int]$a.x, [int]$a.y, [int]$a.width, [int]$a.height, $true) } }
      return @{ ok=1 }
    }
    'clipboard' {
      if ($a.file) { if ($a.picture) { $b = New-Object Drawing.Bitmap $a.file; [Windows.Forms.Clipboard]::SetImage($b); $b.Dispose() } else { $c = New-Object Collections.Specialized.StringCollection; [void]$c.Add($a.file); [Windows.Forms.Clipboard]::SetFileDropList($c) }; return @{ ok=1 } }
      if ($null -ne $a.text) { if ($a.text) { [Windows.Forms.Clipboard]::SetText($a.text) } else { [Windows.Forms.Clipboard]::Clear() }; return @{ ok=1 } }
      $r = @{ text=[Windows.Forms.Clipboard]::GetText(); files=@([Windows.Forms.Clipboard]::GetFileDropList()) }
      if ([Windows.Forms.Clipboard]::ContainsImage()) { $i = [Windows.Forms.Clipboard]::GetImage(); $o = [T1]::Scale($i, [Math]::Min(1.0, $MAX / [Math]::Max($i.Width, $i.Height))); $r.data = [T1]::Jpeg($o, 80); $i.Dispose(); $o.Dispose() }
      return $r
    }
    'pdf' {
      $null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType=WindowsRuntime]; $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]; $null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
      $f = Wait-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($a.file)) ([Windows.Storage.StorageFile])
      try { $d = Wait-Op ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($f)) ([Windows.Data.Pdf.PdfDocument]) } catch { throw (Get-ToolOneMessage 'PDF 打不开，可能有密码或已损坏。' 'Cannot open PDF. It may be encrypted or damaged.') }
      $out = @(); $size = 0; $last = [Math]::Min([int]$a.to, [int]$d.PageCount)
      for ($n = [int]$a.from; $n -le $last -and $size -lt 4e6; $n++) {
        $p = $d.GetPage($n - 1); $o = New-Object Windows.Data.Pdf.PdfPageRenderOptions; $k = 1500 / [Math]::Max($p.Size.Width, $p.Size.Height); $o.DestinationWidth = [uint32]($p.Size.Width * $k); $o.DestinationHeight = [uint32]($p.Size.Height * $k)
        $ras = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream; $k = $asAct.Invoke($null, @($p.RenderToStreamAsync($ras, $o))); [void]$k.Wait(20000)
        $b = New-Object Drawing.Bitmap ([IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($ras)); $j = [T1]::Jpeg($b, 80); $size += $j.Length; $page = @{ n=$n; data=$j }
        if ($a.words) { $page.text = (@(Get-Text $b | ForEach-Object { $_.t }) -join "`n") }
        $out += $page; $b.Dispose(); $ras.Dispose(); $p.Dispose()
      }
      return @{ pages=[int]$d.PageCount; list=$out }
    }
  }
  throw (Get-ToolOneMessage "未知操作：$($a.do)" "Unknown action: $($a.do)")
}
while ($null -ne ($line = $stdin.ReadLine())) {
  $req = $line | ConvertFrom-Json
  try { $out = Invoke-Request $req } catch { $m = $_.Exception; while ($m.InnerException) { $m = $m.InnerException }; $out = @{ error=$m.Message } }
  $out.id = $req.id
  [Console]::Out.WriteLine((ConvertTo-Json $out -Compress -Depth 6)); [Console]::Out.Flush()
}
