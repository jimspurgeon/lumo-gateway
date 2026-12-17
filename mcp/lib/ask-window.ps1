# lumo-harness gate escalation prompt. Soft corner card (WPF, no focus steal,
# no taskbar entry), auto-deny countdown, OPTIONAL standing-order capture:
# type a rule with your Allow and it is recorded verbatim, consulted on future
# decisions. Verdicts on stdout: ALLOW / ALLOW_ORDER::<rule> / DENY / AUTO_DENY.
param([string]$BodyFile = '', [int]$TimeoutSec = 180)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework

$script:result = 'AUTO_DENY'
$body = ''
if ($BodyFile -and (Test-Path -LiteralPath $BodyFile)) { $body = Get-Content -Raw -LiteralPath $BodyFile }

[xml]$xaml = @'
<Window xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation'
        xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml'
        Title='lumo-harness gate' WindowStyle='None' AllowsTransparency='True'
        Background='Transparent' ShowActivated='False' ShowInTaskbar='False'
        ResizeMode='NoResize' SizeToContent='Height' Width='420'
        Topmost='True' WindowStartupLocation='Manual'>
  <Border Background='#1A1A2E' CornerRadius='10' Padding='14'
          BorderBrush='#6D4AFF' BorderThickness='1' Margin='6'>
    <StackPanel>
      <TextBlock Text='lumo-harness gate' Foreground='#9B8AFF' FontWeight='Bold' FontSize='13'/>
      <ScrollViewer MaxHeight='340' VerticalScrollBarVisibility='Auto' Margin='0,10,0,12'>
        <TextBlock x:Name='Body' Foreground='#E8E8F0' FontSize='12' TextWrapping='Wrap'/>
      </ScrollViewer>
      <TextBlock Text='Optional standing order (kept verbatim for THIS session, consulted on this session decisions):'
                 Foreground='#77778F' FontSize='10' TextWrapping='Wrap' Margin='0,0,0,4'/>
      <TextBox x:Name='OrderBox' Background='#232338' Foreground='#E8E8F0' BorderBrush='#44446A'
               BorderThickness='1' Padding='6,4' FontSize='12' Margin='0,0,0,10'/>
      <Grid>
        <TextBlock x:Name='Countdown' Foreground='#8888A0' FontSize='11' VerticalAlignment='Center'/>
        <StackPanel Orientation='Horizontal' HorizontalAlignment='Right'>
          <Button x:Name='Deny' Content='Deny' Width='66' Height='28' Margin='0,0,8,0'
                  Background='#33224D' Foreground='White' BorderThickness='0' Focusable='False'/>
          <Button x:Name='Allow' Content='Allow' Width='66' Height='28' Margin='0,0,8,0'
                  Background='#6D4AFF' Foreground='White' BorderThickness='0' Focusable='False'/>
          <Button x:Name='AllowOrder' Content='Allow + remember' Height='28' Padding='10,0'
                  Background='#4A3180' Foreground='White' BorderThickness='0' Focusable='False'/>
        </StackPanel>
      </Grid>
    </StackPanel>
  </Border>
</Window>
'@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$window = [System.Windows.Markup.XamlReader]::Load($reader)
$window.FindName('Body').Text = $body
$script:cd = $window.FindName('Countdown')
$orderBox = $window.FindName('OrderBox')

$window.FindName('Allow').Add_Click({ $script:result = 'ALLOW'; $window.Close() })
$window.FindName('Deny').Add_Click({ $script:result = 'DENY'; $window.Close() })
$window.FindName('AllowOrder').Add_Click({
  $t = $orderBox.Text.Trim()
  if ($t) { $script:result = 'ALLOW_ORDER::' + $t } else { $script:result = 'ALLOW' }
  $window.Close()
})

$script:left = $TimeoutSec
$script:timer = New-Object System.Windows.Threading.DispatcherTimer
$script:timer.Interval = [TimeSpan]::FromMilliseconds(1000)
$script:timer.Add_Tick({
  $script:left = $script:left - 1
  if ($script:left -lt 0) { $script:timer.Stop(); $window.Close() }
  else { $script:cd.Text = "auto-deny in $script:left s" }
})

$wa = [System.Windows.SystemParameters]::WorkArea
$window.Left = $wa.Right - 440
$window.Top = $wa.Bottom - 240
$window.Add_ContentRendered({
  $window.Left = $wa.Right - $window.ActualWidth - 12
  $window.Top = $wa.Bottom - $window.ActualHeight - 12
})

$script:timer.Start()
$null = $window.ShowDialog()
try { $script:timer.Stop() } catch {}
Write-Output $script:result
