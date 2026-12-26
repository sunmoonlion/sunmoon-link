$ErrorActionPreference = 'Stop'
# Link gives this dialog private pipes. No listener, command interpreter, path
# argument or foreground activation. An unlocked, unelevated user must be here.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
namespace SunMoonDesktop {
  public static class Gate {
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hwnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int id);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern int GetWindowText(IntPtr hwnd, StringBuilder title, int limit);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern bool GetUserObjectInformation(IntPtr handle, int info, StringBuilder text, int size, out int used);
    [DllImport("wtsapi32.dll")] static extern bool WTSQuerySessionInformation(IntPtr server, int session, int kind, out IntPtr value, out int size);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr value);
    [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr token);
    [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int kind, out int elevated, int size, out int used);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    static readonly int Session = Process.GetCurrentProcess().SessionId;
    public static bool Unlocked() {
      IntPtr value;
      int bytes;
      if (Session <= 0 || !WTSQuerySessionInformation(IntPtr.Zero,Session,8,out value,out bytes)) return false;
      try { if (bytes != 4 || Marshal.ReadInt32(value) != 0) return false; }
      finally { WTSFreeMemory(value); }
      IntPtr desktop = OpenInputDesktop(0,false,1);
      if (desktop == IntPtr.Zero) return false;
      try {
        var name = new StringBuilder(256);
        return GetUserObjectInformation(desktop,2,name,512,out bytes) &&
          String.Equals(name.ToString(),"Default",StringComparison.OrdinalIgnoreCase);
      } finally { CloseDesktop(desktop); }
    }
    public static bool SameUser(Process app) {
      IntPtr token;
      if (app.SessionId != Session || !OpenProcessToken(app.Handle,8,out token)) return false;
      try {
        int elevated,used;
        if (!GetTokenInformation(token,20,out elevated,4,out used) || elevated != 0) return false;
        using (var user = WindowsIdentity.GetCurrent())
        using (var other = new WindowsIdentity(token)) return user.User.Equals(other.User);
      } finally { CloseHandle(token); }
    }
    public static IntPtr Foreground() {
      IntPtr h = GetForegroundWindow();
      return IsWindowVisible(h) && IsWindowEnabled(h) && !IsIconic(h) ? h : IntPtr.Zero;
    }
    public static void Reveal(IntPtr hwnd) {
      // Node starts this helper with SW_HIDE, so the first WinForms window can
      // stay invisible while ShowDialog waits. SW_SHOWNA shows it without
      // taking the foreground.
      if (hwnd != IntPtr.Zero) ShowWindow(hwnd, 8);
    }
    public static int Owner(IntPtr hwnd) {
      int id;
      return GetWindowThreadProcessId(hwnd,out id) == 0 ? 0 : id;
    }
    public static string Title(IntPtr hwnd) {
      var result = new StringBuilder(256);
      int n = GetWindowText(hwnd,result,result.Capacity);
      return (n < 1 || n >= 255) ? "" : result.ToString();
    }
  }
}
'@
$Utf8 = New-Object Text.UTF8Encoding($false,$true)
$Reader = New-Object IO.StreamReader([Console]::OpenStandardInput(),$Utf8)
$Writer = New-Object IO.StreamWriter([Console]::OpenStandardOutput(),$Utf8)
$Writer.AutoFlush = $true
function Send-UiReply([hashtable]$Value) {
    $Writer.WriteLine(($Value | ConvertTo-Json -Compress -Depth 4))
}
$Request = $Reader.ReadLine() | ConvertFrom-Json
if (-not [SunMoonDesktop.Gate]::Unlocked() -or -not [SunMoonDesktop.Gate]::SameUser([Diagnostics.Process]::GetCurrentProcess())) { exit 2 }
$Mutex = New-Object Threading.Mutex($false,'Local\SunMoonLink-WindowControl')
if (-not $Mutex.WaitOne(0,$false)) { $Mutex.Dispose(); exit 3 }
$IsBrowser = $Request.mode -eq 'browser'
$script:TargetPid = 0
$script:Candidate = $null
$script:Phase = 'initial'
$script:Paused = $false
function Find-ApprovedApp([IntPtr]$Handle) {
    $OwnerId = [SunMoonDesktop.Gate]::Owner($Handle)
    if ($OwnerId -le 0 -or $OwnerId -eq $PID -or ($IsBrowser -and $OwnerId -ne $script:TargetPid)) { return }
    $App = $null
    try {
        $App = [Diagnostics.Process]::GetProcessById($OwnerId)
        if (-not [SunMoonDesktop.Gate]::SameUser($App)) { return }
        $Module = $App.MainModule
        $Name = $Module.ModuleName
        if ($IsBrowser) {
            if ($Name -notin @('chrome.exe','msedge.exe')) { return }
        } else {
            if ($Name -ne $Request.image -or $Name -in @('node.exe','pwsh.exe','powershell.exe','cmd.exe','conhost.exe','explorer.exe','mmc.exe','wscript.exe','cscript.exe','msedge.exe','chrome.exe','cua-driver.exe')) { return }
            if ($Module.FileVersionInfo.FileVersion -cne $Request.version) { return }
            if ((Get-FileHash -Algorithm SHA256 -LiteralPath $Module.FileName).Hash -ne $Request.binary) { return }
        }
        $Title = [SunMoonDesktop.Gate]::Title($Handle)
        if (-not $Title -or $Title -match '[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]') { return }
        if ($App.HasExited -or $Handle -ne [SunMoonDesktop.Gate]::Foreground()) { return }
        return @{ pid=$OwnerId; window_id=$Handle.ToInt64(); title=$Title; start=$App.StartTime.ToFileTimeUtc().ToString(); name=$Name; version=$Module.FileVersionInfo.FileVersion }
    } catch { return }
    finally { if ($App) { $App.Dispose() } }
}
function Test-UiTarget {
    $Item = $script:Candidate
    $Handle = [SunMoonDesktop.Gate]::Foreground()
    if (-not $Item -or $Handle.ToInt64() -ne $Item.window_id -or [SunMoonDesktop.Gate]::Owner($Handle) -ne $Item.pid) { return $false }
    $App = $null
    try {
        $App = [Diagnostics.Process]::GetProcessById($Item.pid)
        return (-not $App.HasExited -and $App.StartTime.ToFileTimeUtc().ToString() -eq $Item.start -and [SunMoonDesktop.Gate]::SameUser($App) -and [SunMoonDesktop.Gate]::Title($Handle) -ceq $Item.title)
    } catch { return $false }
    finally { if ($App) { $App.Dispose() } }
}

[System.Windows.Forms.Application]::EnableVisualStyles()
$Window = New-Object System.Windows.Forms.Form
$Window.Text = 'SunMoon Link · 本机操作确认'
$Window.StartPosition = 'Manual'
$Window.FormBorderStyle = 'FixedDialog'
$Window.AutoScaleMode = 'Dpi'
$Window.Font = New-Object Drawing.Font('Microsoft YaHei UI',10)
$Window.TopMost = $true
$Window.MaximizeBox = $false
$Window.MinimizeBox = $false
$Window.ClientSize = New-Object Drawing.Size(440,476)
$Window.Location = New-Object Drawing.Point(([Windows.Forms.Screen]::PrimaryScreen.WorkingArea.Right-465),24)
function New-GateButton([int]$Left,[int]$Width,[string]$Caption) {
    $Button = New-Object Windows.Forms.Button
    $Button.SetBounds($Left,422,$Width,40)
    $Button.Text = $Caption
    $Button.UseMnemonic = $false
    $Window.Controls.Add($Button)
    return $Button
}
$Lead = New-Object Windows.Forms.Label
$Lead.SetBounds(15,12,410,30)
$Lead.Text = '核对本机操作申请'
$Window.Controls.Add($Lead)
$Details = New-Object Windows.Forms.TextBox
$Details.SetBounds(15,45,410,255)
$Details.ReadOnly = $true
$Details.Multiline = $true
$Details.ScrollBars = 'Vertical'
$Details.Text = ($Request.lines -join [Environment]::NewLine)
$Window.Controls.Add($Details)
$Hint = New-Object Windows.Forms.Label
$Hint.SetBounds(15,312,410,102)
$Hint.UseMnemonic = $false
$Hint.Text = '仅核对指定窗口。切换账号或收到登录、验证码、付款提示时，请接管并在原问题查回。'
$Window.Controls.Add($Hint)
$Allow = New-GateButton 15 152 '开始选择窗口'
$Pause = New-GateButton 172 74 '暂停'
$Take = New-GateButton 251 74 '接管'
$End = New-GateButton 330 95 '拒绝'
$Pause.Enabled = $false
$Take.Enabled = $false
if ($IsBrowser) { $Allow.Text = '同意开临时浏览器' }
$Window.CancelButton = $End
if ($Request.mode -eq 'file') {
    $script:Phase = 'pick'
    $script:ChosenFile = $null
    $Lead.Text = '核对原件、来源和目的地'
    $Hint.Text = '请从 Link 已允许的本机目录选择上方原件。只会传送名称、大小和摘要均相符的一份文件。'
    $Allow.Text = '在本机选择文件'
    $Pause.Visible = $false
    $Take.Visible = $false
}
function Start-UiSelection {
    $script:Phase = 'select'
    $Allow.Enabled = $false
    $Lead.Text = '请在目标应用中核对账号'
    $Hint.Text = '请手动打开申请中的页面，确认只保留一个标签页或应用窗口。核对完毕后切回此处。'
    $Allow.Text = '核对前台窗口'
    $Allow.Enabled = $true
}
$Allow.Add_Click({
    switch ($script:Phase) {
        'pick' {
            $Picker = New-Object Windows.Forms.OpenFileDialog
            $Picker.Title = '选择清单中的一份原件'
            $Picker.Multiselect = $false
            $Picker.DereferenceLinks = $false
            $Picker.RestoreDirectory = $true
            $Picker.AddExtension = $false
            $Picker.CheckFileExists = $true
            try {
                if ($Picker.ShowDialog($Window) -ne [Windows.Forms.DialogResult]::OK) { return }
                $File = $Picker.FileName
                if (-not [SunMoonDesktop.Gate]::Unlocked() -or $File -notmatch '^[A-Za-z]:\\' -or
                    $File -match '[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]' -or
                    [IO.Path]::GetFileName($File) -cne $Request.name) {
                    $Hint.Text = '请选择与清单同名的本机文件。此次未读取文件。'
                    return
                }
                $script:ChosenFile = $File
                $script:Phase = 'checkFile'
                $Allow.Enabled = $false
                Send-UiReply @{event='selected';file=$File}
            } catch { $Window.Close() }
            finally { $Picker.Dispose() }
        }
        'approveFile' {
            if (-not [SunMoonDesktop.Gate]::Unlocked() -or [SunMoonDesktop.Gate]::Foreground() -ne $Window.Handle) { $Window.Close(); return }
            $script:Phase = 'release'
            $Allow.Enabled = $false
            $End.Text = '撤回'
            $Hint.Text = '正在核权和核对原件。请保持窗口在前台。已发文件请回原问题查收件记录。'
            Send-UiReply @{event='picked';file=$script:ChosenFile}
        }
        'initial' {
            if ($IsBrowser) {
                $Allow.Enabled = $false
                $script:Phase = 'opening'
                $Hint.Text = '正在等待原事项核准创建临时浏览器。请勿在其中办理其他事项。'
                Send-UiReply @{event='launch'}
            } else { Start-UiSelection }
        }
        'select' {
            $script:Phase = 'scanning'
            $Allow.Enabled = $false
            $Hint.Text = '现在请切换到要放行的目标窗口。确认前不会读取控件、输入或点击。'
        }
        'confirm' {
            $script:Phase = 'armed'
            $Allow.Enabled = $false
            $Take.Enabled = $true
            $End.Text = '撤回'
            $Hint.Text = '请重新切到刚才核对的窗口，保持在前台。切窗、锁屏或连接中断会停止后续操作。'
        }
    }
})
$Pause.Add_Click({
    if ($script:Phase -ne 'active') { return }
    if ($script:Paused) {
        $script:Phase = 'return'
        $Pause.Enabled = $false
        $Hint.Text = '请切回原窗口，等待原问题重新核权。'
    } else {
        $script:Paused = $true
        Send-UiReply @{ event='pause' }
        $Pause.Text = '继续'
        $Hint.Text = '本机已暂停。继续时须重新核权。已发动作仍需核对结果。'
    }
})
$Take.Add_Click({ Send-UiReply @{event='takeover'}; $Window.Close() })
$End.Add_Click({
    if ($End.Text -eq '撤回') { Send-UiReply @{event='revoke'} }
    else { Send-UiReply @{event='cancel'} }
    $Window.Close()
})
$script:Reading = $Reader.ReadLineAsync()
$script:Revealed = $false
$Timer = New-Object Windows.Forms.Timer
$Timer.Interval = 80
$Timer.Add_Tick({
    try {
        if (-not [SunMoonDesktop.Gate]::Unlocked()) { throw 'inactive session' }
        if (-not $script:Revealed -and $Window.IsHandleCreated) {
            if (-not [SunMoonDesktop.Gate]::IsWindowVisible($Window.Handle)) {
                [SunMoonDesktop.Gate]::Reveal($Window.Handle)
            }
            $script:Revealed = [SunMoonDesktop.Gate]::IsWindowVisible($Window.Handle)
            if (-not $script:Revealed) { throw 'confirmation window unavailable' }
        }
        if ($script:Reading.IsCompleted) {
            $Line = $script:Reading.GetAwaiter().GetResult()
            if (-not $Line) { $Window.Close(); return }
            $Message = $Line | ConvertFrom-Json
            if ($Message.op -eq 'select' -and $script:Phase -eq 'opening' -and [int]$Message.pid -gt 0) {
                $script:TargetPid = [int]$Message.pid
                Start-UiSelection
            } elseif ($script:Phase -eq 'checkFile' -and $Message.op -eq 'outside') {
                $script:ChosenFile = $null
                $script:Phase = 'pick'
                $Hint.Text = '文件不在 Link 允许的目录内，未读取。请选择已允许目录中的原件。'
                $Allow.Enabled = $true
            } elseif ($script:Phase -eq 'checkFile' -and $Message.op -eq 'confirm') {
                $script:Phase = 'approveFile'
                $Details.AppendText([Environment]::NewLine + '已选  ' + $script:ChosenFile)
                $Details.SelectionStart = $Details.TextLength
                $Details.ScrollToCaret()
                $Hint.Text = '请核对所选文件与上方工作区。允许后将再次核权，核对内容并交付一次。'
                $Allow.Text = '仅允许本次交件'
                $Allow.Enabled = $true
            } elseif ($Message.op -eq 'check' -and $script:Phase -eq 'release' -and [SunMoonDesktop.Gate]::Foreground() -eq $Window.Handle) {
                Send-UiReply @{ event='checked'; sequence=$Message.sequence }
            } elseif ($script:Phase -eq 'active' -and -not $script:Paused -and (Test-UiTarget)) {
                if ($Message.op -eq 'check') {
                    Send-UiReply @{ event='checked'; sequence=$Message.sequence }
                } elseif ($IsBrowser -and $Message.op -eq 'releaseBrowser') {
                    $script:Phase = 'closingBrowser'
                    $Pause.Enabled = $false
                    $Take.Enabled = $false
                    $Lead.Text = '正在关闭临时浏览器'
                    $Hint.Text = '本次输入已结束。请等待原事项核对最终回执。'
                    Send-UiReply @{ event='released'; sequence=$Message.sequence }
                } else { throw 'unexpected window command' }
            } else { throw 'scope changed' }
            $script:Reading = $Reader.ReadLineAsync()
        }
        $Front = [SunMoonDesktop.Gate]::Foreground()
        if ($script:Phase -eq 'release' -and $Front -ne $Window.Handle) { $Window.Close(); return }
        if ($script:Phase -eq 'scanning' -and $Front -ne [IntPtr]::Zero -and $Front -ne $Window.Handle) {
            $Match = Find-ApprovedApp $Front
            if (-not $Match) { return }
            $script:Candidate = $Match
            $script:Phase = 'confirm'
            $Lead.Text = '请核对目标和申请内容，只允许本次查询'
            $Details.AppendText([Environment]::NewLine + '本机目标  ' + $Match.name + '  ' + $Match.version + '  PID ' + $Match.pid + [Environment]::NewLine + '窗口  ' + $Match.title)
            $Details.SelectionStart = $Details.TextLength
            $Details.ScrollToCaret()
            $Hint.Text = '只读取选定窗口的控件，输入上方查询值并点击一次。只回传核验过的结果和操作回执，不回传图片。'
            $Allow.Text = '仅允许本次查询'
            $Allow.Enabled = $true
        } elseif ($script:Phase -in @('armed','return') -and (Test-UiTarget)) {
            if ($script:Phase -eq 'armed') {
                Send-UiReply @{event='bound';target=$script:Candidate}
            } else { Send-UiReply @{event='resume'} }
            $script:Phase = 'active'
            $script:Paused = $false
            $Pause.Enabled = $true
            $Pause.Text = '暂停'
            $Lead.Text = '已放行一次查询'
            $Hint.Text = '放行仅在本次有效。可随时暂停、接管或撤回。最终结果请回原事项核实。'
        } elseif ($script:Phase -eq 'active' -and -not $script:Paused -and $Front -ne $Window.Handle -and -not (Test-UiTarget)) {
            Send-UiReply @{event='changed'}
            $Window.Close()
        }
    } catch { $Window.Close() }
})
try {
    $Timer.Start()
    $Window.Add_Shown({ [SunMoonDesktop.Gate]::Reveal($Window.Handle) })
    [void]$Window.ShowDialog()
} finally {
    $Timer.Dispose()
    $Window.Dispose()
    $Reader.Dispose()
    $Writer.Dispose()
    $Mutex.ReleaseMutex()
    $Mutex.Dispose()
}
