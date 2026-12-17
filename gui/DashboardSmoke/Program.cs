// Run with dotnet run --project gui/DashboardSmoke -c Release.
using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Headless;
using Avalonia.Input;
using Avalonia.Threading;
using Avalonia.VisualTree;
using MultiCodexStateGui;
using MultiCodexStateGui.Models;
using MultiCodexStateGui.ViewModels;
using MultiCodexStateGui.Views;

// The test executable doubles as a CLI fixture. Never start the real CLI.
const string fixture = "MULTICODEXSTATE_SMOKE_CASE";
if (args.Length > 0)
{
    var scenario = Environment.GetEnvironmentVariable(fixture);
    if (scenario == "offline" && (args is ["usage", "--json"] or ["login"]))
    {
        Console.Error.WriteLine("Connection failed");
        Environment.ExitCode = 1;
        return;
    }
    Console.WriteLine(args switch
    {
        ["login"] => "Signed in",
        ["logout"] => "Signed out",
        ["switch", "solo"] => "Switched",
        ["list", "--json"] => $$"""
            [
              {"name":"studio","displayName":"Avery Lin","email":"studio@example.com","archiveFileName":"studio_auth.json",
               "isActive":{{(scenario is "solo" or "signed-out" ? "false" : "true")}},"status":"expired"},
              {"name":"solo","status":"valid","plan":"free","isActive":{{(scenario == "solo" ? "true" : "false")}}},
              {"name":"archived","status":"expired"}
            ]
            """,
        ["usage", "--json"] when scenario == "replaced" => """
            [{"name":"studio","email":"replacement@example.com","ok":true,"resetCredits":99}]
            """,
        ["usage", "--json"] => """
            [
              {"name":"studio","email":"studio@example.com","ok":true,"planType":"pro","status":"valid",
               "expiresAt":4102444800000,"resetCredits":2,"modelUsage":{"nested":{},"example":21},
               "resetCreditExpiries":[4070908800000,4101950094782],
               "windows":[{"label":"5h","usedPercent":32,"remainingPercent":68,"resetAt":4102423320000},
                          {"label":"weekly","usedPercent":64,"remainingPercent":36,"resetAt":4102588800000}]},
              {"name":"solo","ok":true,"resetCredits":0,"windows":[{"label":"monthly","usedPercent":17,"remainingPercent":83}]},
              {"name":"archived","ok":false,"error":"Sign in again"}
            ]
            """,
        _ => throw new InvalidOperationException("Unexpected CLI command")
    });
    return;
}

var executable = Environment.ProcessPath ?? throw new InvalidOperationException("Missing test executable");
Environment.SetEnvironmentVariable("MULTICODEXSTATE_CLI", executable);
Environment.SetEnvironmentVariable(fixture, null);
AppBuilder.Configure<App>().UseSkia().WithInterFont()
    .UseHeadless(new AvaloniaHeadlessPlatformOptions { UseHeadlessDrawing = false })
    .SetupWithoutStarting();

var vm = new MainViewModel();
var window = new MainWindow { DataContext = vm };
using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
vm.PropertyChanged += (_, e) =>
{
    if (e.PropertyName == nameof(vm.IsBusy) && !vm.IsBusy) timeout.Cancel();
};
window.Show();
Dispatcher.UIThread.MainLoop(timeout.Token);
Check(!vm.IsBusy && !vm.HasStatusError && vm.TotalCount == 3, $"Accounts loaded ({vm.StatusText})");
Check(vm.ActiveAccount?.Windows.Count == 2 && vm.Accounts[1].Windows.Count == 1, "Plan-specific windows");
Check(vm.TotalResetCreditsText == "2" && vm.Accounts[0].HasCredits, "Reset credits without a balance");
using var loadedFrame = window.CaptureRenderedFrame();
var resetTimes = window.GetVisualDescendants().OfType<TextBlock>()
    .Where(t => t.IsEffectivelyVisible && t.Classes.Contains("resetTime")).ToArray();
Check(resetTimes.Length == 4, "Show dates in the banner and account row only for windows with a reset time");
foreach (var (label, ms) in new[] { ("5h", 4102423320000L), ("Weekly", 4102588800000L) })
{
    var quota = vm.Accounts[0].Windows.Single(w => w.Label == label);
    var local = DateTimeOffset.FromUnixTimeMilliseconds(ms).ToLocalTime();
    var texts = resetTimes.Where(t => t.DataContext == quota).ToArray();
    Check(texts.Length == 2 && texts.All(t => t.Text == $"{local:MM'/'dd HH':'mm}") &&
        texts.Count(t => t.GetVisualAncestors().OfType<Border>().Any(b => b.Classes.Contains("banner"))) == 1,
        $"{label} shows the local date and 24-hour time in both places");
    Check(window.GetVisualDescendants().OfType<TextBlock>().Count(t =>
        t.IsEffectivelyVisible && t.DataContext == quota && t.Text == quota.ResetCountdown) == 2,
        $"{label} keeps both countdowns visible");
}
var resetCounts = window.GetVisualDescendants().OfType<TextBlock>()
    .Where(t => t.IsEffectivelyVisible && t.Classes.Contains("resetCount"))
    .ToDictionary(t => ((AccountViewModel)t.DataContext!).Name!, t => t.Text);
Check(resetCounts["studio"] == "2" && resetCounts["solo"] == "0" && resetCounts["archived"] == "—",
    "Show each account's reset count, zero or unavailable before expanding details");
var first = DateTimeOffset.FromUnixTimeMilliseconds(4070908800000).ToLocalTime();
var last = DateTimeOffset.FromUnixTimeMilliseconds(4101950094782).ToLocalTime();
var expiryLabel = window.GetVisualDescendants().OfType<TextBlock>()
    .Single(t => t.IsEffectivelyVisible && t.Classes.Contains("creditExpiry"));
Check(expiryLabel.DataContext == vm.Accounts[0] && expiryLabel.Text == $"Next {first:MM'/'dd HH':'mm}" &&
    vm.NextCreditExpiryText == $"Next expiry {first:MM'/'dd}", "Show the first local credit expiry for positive balances only");
Check(vm.Accounts[0].ModelUsageItems.Single().Model == "example", "Numeric model usage only");
Check(vm.ActiveAccount is { IsHealthy: true, ExpiresAt: 4102444800000 } && vm.HealthyCount == 2,
    "Use renewed status and expiry without a second refresh");
Check(vm.Accounts[1].IsHealthy, "Keep list status for older usage documents");
Check(vm.StatusText.Contains("2 of 3"), "Show partial usage results");

window.Width = window.MinWidth;
window.Height = window.MinHeight;
using var frame = window.CaptureRenderedFrame();
var bars = window.GetVisualDescendants().OfType<ProgressBar>()
    .Where(b => b.IsEffectivelyVisible && b.DataContext is WindowViewModel).Take(2).ToArray();
Check(bars.Length == 2 && bars[0].Bounds.Width > 0 &&
    bars[0].TranslatePoint(new Point(bars[0].Bounds.Width, 0), window)!.Value.X <
    bars[1].TranslatePoint(default, window)!.Value.X, "Separate quota bars at minimum width");
Check(resetTimes.All(t => t.Bounds.Width >= t.TextLayout.Width && t.Bounds.Height > 0),
    "Keep both local reset times readable at minimum width");
Check(expiryLabel.Bounds.Width >= expiryLabel.TextLayout.Width &&
    expiryLabel.TranslatePoint(default, window)!.Value.X > bars[1].TranslatePoint(new Point(bars[1].Bounds.Width, 0), window)!.Value.X,
    "Credit expiry fits beside weekly usage at minimum width");

var details = window.GetVisualDescendants().OfType<ToggleButton>()
    .First(b => b.IsEffectivelyVisible && b.Classes.Contains("details"));
var point = details.TranslatePoint(new Point(details.Bounds.Width / 2, details.Bounds.Height / 2), window)!.Value;
window.MouseMove(point);
window.MouseDown(point, MouseButton.Left);
window.MouseUp(point, MouseButton.Left);
Check(vm.Accounts[0].IsExpanded, "Expand details");
using var expandedFrame = window.CaptureRenderedFrame();
var creditDetails = window.GetVisualDescendants().OfType<TextBlock>()
    .Single(t => t.IsEffectivelyVisible && t.Classes.Contains("creditDetails"));
Check(creditDetails.Text == $"Reset credit expires {first:yyyy'/'MM'/'dd HH':'mm 'UTC'zzz}{Environment.NewLine}" +
    $"Reset credit expires {last:yyyy'/'MM'/'dd HH':'mm 'UTC'zzz}", "Show all credit expiries with year and local offset");
var scroll = window.FindControl<ScrollViewer>("ArchiveScroll")!;
scroll.ScrollToEnd();
using var scrolled = window.CaptureRenderedFrame();
Check(scroll.Offset.Y > 0, "Scroll the archive");
vm.SearchQuery = "Avery";
Check(scroll.Offset.Y == 0, "Return to the first match");
Check(vm.FilteredAccounts.Single().IsActive, "Find by display name");
using var searching = window.CaptureRenderedFrame();
var clear = window.GetVisualDescendants().OfType<Button>().Single(b => b.Command == vm.ClearSearchCommand);
var clearPoint = clear.TranslatePoint(new Point(clear.Bounds.Width / 2, clear.Bounds.Height / 2), window)!.Value;
window.MouseMove(clearPoint);
window.MouseDown(clearPoint, MouseButton.Left);
window.MouseUp(clearPoint, MouseButton.Left);
Check(!vm.HasSearch && vm.FilteredAccounts.Count == 3, "Clear a search with one click");
vm.SearchQuery = "absent";
Check(vm.IsFilterEmpty, "No results");
vm.ClearFiltersCommand.Execute(null);
vm.FilterMode = "alerts";
Check(vm.FilteredAccounts.Single().Name == "archived", "Show account errors");
vm.FilterMode = "all";
vm.SortMode = "remaining";
Check(vm.FilteredAccounts.Select(a => a.Name).SequenceEqual(["studio", "solo", "archived"]),
    "Active first, then highest remaining quota");

var studio = vm.Accounts[0];
var oldCli = new AccountViewModel();
oldCli.ApplyUsage(new UsageInfo { Ok = true, ResetCredits = 1 });
Check(oldCli.HasResetCredits && !oldCli.HasResetCreditExpiries && oldCli.ResetCreditExpiryText == "Expiry unavailable",
    "Older CLI still shows the count without inventing a date");
studio.ApplyUsage(new UsageInfo { Ok = true, ResetCredits = 3,
    ResetCreditExpiries = [1, 1, last.ToUnixTimeMilliseconds()] });
vm.UpdateCountdowns();
Check(studio.ResetCreditExpiryText == $"Expires {last:MM'/'dd HH':'mm}" && vm.TotalResetCreditsText == "1" &&
    vm.NextCreditExpiryText == $"Next expiry {last:MM'/'dd}", "Advance the row and total when multiple credits expire together");
WaitFor(vm.RefreshCommand.ExecuteAsync(null));
vm.FilterMode = "healthy";
studio.ExpiresAt = DateTimeOffset.UtcNow.AddMinutes(1).ToUnixTimeMilliseconds();
vm.UpdateCountdowns();
Check(studio.Status == "expiring" && vm.HealthyCount == 1 && vm.AlertCount == 2 &&
    vm.FilteredAccounts.Single().Name == "solo", "Update warnings, counts and filters together");
vm.FilterMode = "alerts";
studio.ExpiresAt = DateTimeOffset.UtcNow.AddSeconds(-1).ToUnixTimeMilliseconds();
vm.UpdateCountdowns();
Check(studio.AlertLabel == "Expired" && vm.FilteredAccounts.Contains(studio), "Update expiry while open");

var sawCachedUsage = false;
studio.PropertyChanged += (_, e) =>
{
    if (e.PropertyName == nameof(studio.IsLoading) && studio.IsLoading)
        sawCachedUsage = studio.HasWindows && !studio.ShowFetchingUsage;
};
WaitFor(vm.RefreshCommand.ExecuteAsync(null));
Check(sawCachedUsage && vm.ActiveAccount is { IsExpanded: true, HasWindows: true },
    "Keep charts and expanded details during refresh");
Check(vm.FilteredAccounts.Single().Name == "archived", "Remove renewed account from alerts");
vm.ClearFiltersCommand.Execute(null);
Check(vm.SortMode == "remaining", "Clear filters without changing order");
Environment.SetEnvironmentVariable(fixture, "solo");
WaitFor(vm.SwitchCommand.ExecuteAsync(vm.Accounts[1]));
Check(vm.ActiveAccount?.Name == "solo" && vm.FilteredAccounts[0].IsActive, "Refresh the active marker after switching");
Environment.SetEnvironmentVariable(fixture, "signed-out");
WaitFor(vm.LogoutCommand.ExecuteAsync(null));
Check(!vm.IsBusy && !vm.HasStatusError && !vm.HasActiveAccount, "Refresh after sign-out");
Environment.SetEnvironmentVariable(fixture, "offline");
WaitFor(vm.LoginCommand.ExecuteAsync(null));
Check(!vm.IsBusy && vm.HasStatusError && vm.StatusText.Contains("Connection failed"),
    "Show sign-in failure in the dashboard");
Environment.SetEnvironmentVariable(fixture, null);
WaitFor(vm.LoginCommand.ExecuteAsync(null));
Check(!vm.IsBusy && !vm.HasStatusError && vm.ActiveAccount?.Name == "studio", "Refresh after sign-in");
Environment.SetEnvironmentVariable(fixture, "offline");
vm.LastRefreshedText = "Previous sync";
WaitFor(vm.RefreshCommand.ExecuteAsync(null));
Check(!vm.HasToast && vm.HasStatusError && vm.LastRefreshedText == "Previous sync" &&
    !vm.HasNextCreditExpiry && vm.Accounts.All(a => !a.IsLoading && !a.HasUsage && !a.HasWindows && !a.HasCredits && !a.HasResetCreditExpiries),
    "Failed refresh clears readings and keeps the last successful sync time");
Environment.SetEnvironmentVariable(fixture, "replaced");
WaitFor(vm.RefreshCommand.ExecuteAsync(null));
Check(vm.Accounts[0].HasError && !vm.Accounts[0].HasCredits && vm.Accounts[1].HasError,
    "Reject usage for missing or replaced accounts");
window.Close();

static void WaitFor(Task task)
{
    using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
    task.GetAwaiter().OnCompleted(timeout.Cancel);
    Dispatcher.UIThread.MainLoop(timeout.Token);
    if (!task.IsCompleted) throw new TimeoutException("Dashboard command did not finish");
    task.GetAwaiter().GetResult();
}

static void Check(bool passed, string message)
{
    if (!passed) throw new InvalidOperationException(message);
    Console.WriteLine($"PASS: {message}");
}
