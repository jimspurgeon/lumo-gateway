# lumo-harness intent card. Soft corner card (WPF, no focus steal, no taskbar
# entry). Shows a plain-language summary of what the agent understands the
# user wants, plus optional multiple-choice intent questions. NO command text,
# NO technical jargon. Writes a JSON answer file:
#   { verdict: YES|NO|CORRECT|TIMEOUT, correction, answers: [{q,a}] }
param([string]$SpecFile = '', [int]$TimeoutSec = 180, [string]$AnswerFile = '')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework

$spec = $null
if ($SpecFile -and (Test-Path -LiteralPath $SpecFile)) {
  try { $spec = (Get-Content -Raw -LiteralPath $SpecFile) | ConvertFrom-Json } catch { $spec = $null }
}
$headerText = 'Quick check-in'
$summaryText = ''
if ($spec) {
  if ($spec.header) { $headerText = [string]$spec.header }
  if ($spec.summary) { $summaryText = [string]$spec.summary }
}

$script:verdict = 'TIMEOUT'
$script:questions = @()
$script:radios = New-Object System.Collections.ArrayList

[xml]$xaml = @'
<Window xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation'
        xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml'
        Title='lumo intent check' WindowStyle='None' AllowsTransparency='True'
        Background='Transparent' ShowActivated='False' ShowInTaskbar='False'
        ResizeMode='NoResize' SizeToContent='Height' Width='460'
        Topmost='True' WindowStartupLocation='Manual'>
  <Border Background='#1A1A2E' CornerRadius='10' Padding='16'
          BorderBrush='#6D4AFF' BorderThickness='1' Margin='6'>
    <StackPanel>
      <TextBlock x:Name='Header' Foreground='#9B8AFF' FontWeight='Bold' FontSize='12'/>
      <ScrollViewer MaxHeight='400' VerticalScrollBarVisibility='Auto' Margin='0,8,0,8'>
        <StackPanel x:Name='Body'/>
      </ScrollViewer>
      <TextBlock Text='Add a note or correction in your own words (optional):'
                 Foreground='#77778F' FontSize='10' TextWrapping='Wrap' Margin='0,0,0,4'/>
      <TextBox x:Name='NoteBox' Background='#232338' Foreground='#E8E8F0' BorderBrush='#44446A'
               BorderThickness='1' Padding='6,4' FontSize='12' Margin='0,0,0,10'/>
      <Grid>
        <TextBlock x:Name='Countdown' Foreground='#8888A0' FontSize='11' VerticalAlignment='Center'/>
        <StackPanel Orientation='Horizontal' HorizontalAlignment='Right'>
          <Button x:Name='No' Content='No' Width='62' Height='30' Margin='0,0,8,0'
                  Background='#33224D' Foreground='White' BorderThickness='0' Focusable='False'/>
          <Button x:Name='Correct' Content='Not quite' Width='80' Height='30' Margin='0,0,8,0'
                  Background='#4A3180' Foreground='White' BorderThickness='0' Focusable='False'/>
          <Button x:Name='Yes' Content='Yes, that is right' Height='30' Padding='12,0'
                  Background='#6D4AFF' Foreground='White' BorderThickness='0' Focusable='False'/>
        </StackPanel>
      </Grid>
    </StackPanel>
  </Border>
</Window>
'@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$window = [System.Windows.Markup.XamlReader]::Load($reader)
$window.FindName('Header').Text = $headerText
$body = $window.FindName('Body')
$textBrush = [System.Windows.Media.Brushes]::White

function Add-Text([string]$text, [double]$size, [bool]$bold) {
  $tb = New-Object System.Windows.Controls.TextBlock
  $tb.Text = $text
  $tb.TextWrapping = [System.Windows.TextWrapping]::Wrap
  $tb.FontSize = $size
  $tb.Foreground = $textBrush
  $tb.Margin = New-Object System.Windows.Thickness(0, 0, 0, 6)
  if ($bold) { $tb.FontWeight = [System.Windows.FontWeights]::SemiBold }
  [void]$body.Children.Add($tb)
}

Add-Text $summaryText 15 $false

if ($spec -and $spec.questions) {
  $qi = 0
  foreach ($q in $spec.questions) {
    Add-Text ([string]$q.q) 13 $true
    $oi = 0
    foreach ($opt in $q.options) {
      $rb = New-Object System.Windows.Controls.RadioButton
      $rb.Content = [string]$opt
      $rb.Foreground = $textBrush
      $rb.FontSize = 13
      $rb.GroupName = 'q' + $qi
      $rb.Margin = New-Object System.Windows.Thickness(0, 0, 0, 4)
      [void]$body.Children.Add($rb)
      [void]$script:radios.Add(@{ q = [string]$q.q; a = [string]$opt; rb = $rb })
      $oi++
    }
    $script:questions += [string]$q.q
    $qi++
  }
}

function Get-Answers {
  $out = @()
  foreach ($entry in $script:radios) {
    if ($entry.rb.IsChecked -eq $true) {
      $out += @{ q = $entry.q; a = $entry.a }
    }
  }
  return ,$out
}

$noteBox = $window.FindName('NoteBox')
$window.FindName('Yes').Add_Click({ $script:verdict = 'YES'; $window.Close() })
$window.FindName('No').Add_Click({ $script:verdict = 'NO'; $window.Close() })
$window.FindName('Correct').Add_Click({ $script:verdict = 'CORRECT'; $window.Close() })

$script:left = $TimeoutSec
$script:cd = $window.FindName('Countdown')
$script:timer = New-Object System.Windows.Threading.DispatcherTimer
$script:timer.Interval = [TimeSpan]::FromMilliseconds(1000)
$script:timer.Add_Tick({
  $script:left = $script:left - 1
  if ($script:left -lt 0) { $script:timer.Stop(); $window.Close() }
  else { $script:cd.Text = "waiting $script:left s" }
})

$wa = [System.Windows.SystemParameters]::WorkArea
$window.Left = $wa.Right - 480
$window.Top = $wa.Bottom - 300
$window.Add_ContentRendered({
  $window.Left = $wa.Right - $window.ActualWidth - 12
  $window.Top = $wa.Bottom - $window.ActualHeight - 12
})

$script:timer.Start()
$null = $window.ShowDialog()
try { $script:timer.Stop() } catch {}

$payload = @{
  verdict = $script:verdict
  correction = [string]$noteBox.Text
  answers = (Get-Answers)
}
$json = $payload | ConvertTo-Json -Depth 5 -Compress
if ($AnswerFile) { Set-Content -LiteralPath $AnswerFile -Value $json -Encoding UTF8 }
else { Write-Output $json }
