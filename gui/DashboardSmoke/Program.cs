// Run with dotnet run --project gui/DashboardSmoke -c Release.
using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Headless;
using Avalonia.Input;
using Avalonia.Threading;
using Avalonia.VisualTree;
using MultiCodexStateGui;
using MultiCodexStateGui.ViewModels;
using MultiCodexStateGui.Views;

// The test executable doubles as a read-only CLI fixture. Never start the real CLI.
if (args.Length > 0)
{
    Console.WriteLine(args switch
    {
        ["list", "--json"] => """
            [
              {"name":"studio","displayName":"Avery Lin","archiveFileName":"studio_auth.json","isActive":true,"status":"valid"},
              {"name":"solo","status":"valid","plan":"free"},
              {"name":"archived","status":"expired"}
            ]
            """,
        ["usage", "--json"] => """
            [
              {"name":"studio","ok":true,"planType":"pro","resetCredits":2,"modelUsage":{"nested":{},"example":21},
               "windows":[{"label":"5h","usedPercent":32,"remainingPercent":68},{"label":"weekly","usedPercent":64,"remainingPercent":36}]},
              {"name":"solo","ok":true,"windows":[{"label":"monthly","usedPercent":17,"remainingPercent":83}]},
              {"name":"archived","ok":false,"error":"Sign in again"}
            ]
            """,
        _ => throw new InvalidOperationException("Unexpected CLI command")
    });
    return;
}

var executable = Environment.ProcessPath ?? throw new InvalidOperationException("Missing test executable");
Environment.SetEnvironmentVariable("MULTICODEXSTATE_CLI", executable);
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
Check(vm.Accounts[0].ModelUsageItems.Single().Model == "example", "Numeric model usage only");

window.Width = window.MinWidth;
window.Height = window.MinHeight;
using var frame = window.CaptureRenderedFrame();
var bars = window.GetVisualDescendants().OfType<ProgressBar>()
    .Where(b => b.IsEffectivelyVisible && b.DataContext is WindowViewModel).Take(2).ToArray();
Check(bars.Length == 2 && bars[0].Bounds.Width > 0 &&
    bars[0].TranslatePoint(new Point(bars[0].Bounds.Width, 0), window)!.Value.X <
    bars[1].TranslatePoint(default, window)!.Value.X, "Separate quota bars at minimum width");

var details = window.GetVisualDescendants().OfType<ToggleButton>()
    .First(b => b.IsEffectivelyVisible && b.Classes.Contains("details"));
var point = details.TranslatePoint(new Point(details.Bounds.Width / 2, details.Bounds.Height / 2), window)!.Value;
window.MouseMove(point);
window.MouseDown(point, MouseButton.Left);
window.MouseUp(point, MouseButton.Left);
Check(vm.Accounts[0].IsExpanded, "Expand details");
var scroll = window.FindControl<ScrollViewer>("ArchiveScroll")!;
scroll.ScrollToEnd();
using var scrolled = window.CaptureRenderedFrame();
Check(scroll.Offset.Y > 0, "Scroll the archive");
vm.SearchQuery = "Avery";
Check(scroll.Offset.Y == 0, "Return to the first match");
Check(vm.FilteredAccounts.Single().IsActive, "Find by display name");
vm.SearchQuery = "absent";
Check(vm.IsFilterEmpty, "No results");
vm.ClearFiltersCommand.Execute(null);
vm.FilterMode = "alerts";
Check(vm.FilteredAccounts.Single().Name == "archived", "Show account errors");
vm.FilterMode = "all";
vm.SortMode = "remaining";
Check(vm.FilteredAccounts.Select(a => a.Name).SequenceEqual(["studio", "solo", "archived"]),
    "Active first, then highest remaining quota");
window.Close();

static void Check(bool passed, string message)
{
    if (!passed) throw new InvalidOperationException(message);
    Console.WriteLine($"PASS: {message}");
}
