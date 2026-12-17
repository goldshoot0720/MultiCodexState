using System.Text.Json;
using Avalonia.Threading;
using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;
using MultiCodexStateGui.Models;
using MultiCodexStateGui.Services;

namespace MultiCodexStateGui.ViewModels;

public partial class MainViewModel : ViewModelBase
{
    private readonly CliService _cli;
    private CancellationTokenSource? _toastCts;

    public IReadOnlyList<AccountViewModel> Accounts { get; private set; } = [];

    [ObservableProperty]
    private IReadOnlyList<AccountViewModel> _filteredAccounts = [];

    public event EventHandler<string>? CopyRequested;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(ShowEmptyState))]
    [NotifyPropertyChangedFor(nameof(ShowLoadingState))]
    private bool _isBusy;

    [ObservableProperty]
    private string _statusText = "Initializing…";

    [ObservableProperty]
    private bool _hasStatusError;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(ShowEmptyState))]
    [NotifyPropertyChangedFor(nameof(ShowLoadingState))]
    private bool _isEmpty = true;

    public bool ShowEmptyState => IsEmpty && !IsBusy;
    public bool ShowLoadingState => IsEmpty && IsBusy;

    [ObservableProperty]
    private bool _isFilterEmpty;

    // ── Search, Filter & Sort ────────────────────────────────────────

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(HasSearch))]
    private string _searchQuery = string.Empty;

    public bool HasSearch => !string.IsNullOrEmpty(SearchQuery);

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(IsFilterAll))]
    [NotifyPropertyChangedFor(nameof(IsFilterActive))]
    [NotifyPropertyChangedFor(nameof(IsFilterHealthy))]
    [NotifyPropertyChangedFor(nameof(IsFilterAlerts))]
    private string _filterMode = "all";

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(SortLabel))]
    private string _sortMode = "default";

    public bool IsFilterAll => FilterMode == "all";
    public bool IsFilterActive => FilterMode == "active";
    public bool IsFilterHealthy => FilterMode == "healthy";
    public bool IsFilterAlerts => FilterMode == "alerts";

    public string SortLabel => SortMode switch
    {
        "remaining" => "Quota",
        "name" => "Name",
        _ => "Default"
    };

    [ObservableProperty]
    private int _totalCount;

    [ObservableProperty]
    private int _healthyCount;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(HasAlerts))]
    private int _alertCount;

    public bool HasAlerts => AlertCount > 0;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(HasActiveAccount))]
    private AccountViewModel? _activeAccount;

    public bool HasActiveAccount => ActiveAccount != null;

    [ObservableProperty]
    private string _quotaPlaceholder = "No active session";

    [ObservableProperty]
    private string _totalResetCreditsText = "\u2014";

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(HasNextCreditExpiry))]
    private string? _nextCreditExpiryText;

    public bool HasNextCreditExpiry => NextCreditExpiryText != null;

    [ObservableProperty]
    private string _lastRefreshedText = "Awaiting sync";

    // ── Floating Toast & Paths HUD ───────────────────────────────────

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(HasToast))]
    private string? _toastMessage;

    public bool HasToast => !string.IsNullOrWhiteSpace(ToastMessage);

    [ObservableProperty]
    private bool _isHudOpen;

    [ObservableProperty]
    private bool _isWhereLoading;

    [ObservableProperty]
    private string _authJsonPath = "\u2014";

    [ObservableProperty]
    private string _accountsDirPath = "\u2014";

    [ObservableProperty]
    private string _codexBinaryPath = "\u2014";

    public MainViewModel() : this(new CliService()) { }

    public MainViewModel(CliService cli)
    {
        _cli = cli;

        // Auto-load once the window has rendered.
        Dispatcher.UIThread.Post(async () => await RefreshAsync());
    }

    partial void OnSearchQueryChanged(string value) => ApplyFilterAndSort();
    partial void OnFilterModeChanged(string value) => ApplyFilterAndSort();
    partial void OnSortModeChanged(string value) => ApplyFilterAndSort();

    partial void OnHasStatusErrorChanged(bool value)
    {
        if (value) ToastMessage = null;
    }

    // ── Theme & Visual Commands ──────────────────────────────────────

    [RelayCommand]
    private void SelectTheme(string? themeId)
    {
        if (string.IsNullOrWhiteSpace(themeId)) return;
        var name = ThemeManager.Apply(themeId);
        ShowToast($"Accent color: {name}");
    }

    // ── Filter & Sort Commands ───────────────────────────────────────

    [RelayCommand]
    private void SetFilter(string? mode)
    {
        FilterMode = string.IsNullOrWhiteSpace(mode) ? "all" : mode;
    }

    [RelayCommand]
    private void SetSort(string? mode)
    {
        SortMode = string.IsNullOrWhiteSpace(mode) ? "default" : mode;
    }

    [RelayCommand]
    private void ClearSearch() => SearchQuery = string.Empty;

    [RelayCommand]
    private void ClearFilters()
    {
        ClearSearch();
        FilterMode = "all";
    }

    // ── Clipboard & HUD Commands ─────────────────────────────────────

    [RelayCommand]
    private void CopyEmail(AccountViewModel? account)
    {
        if (account == null || string.IsNullOrWhiteSpace(account.Email)) return;
        CopyRequested?.Invoke(this, account.Email);
        ShowToast($"Copied {account.Email}");
    }

    [RelayCommand]
    private void CopyText(string? value)
    {
        if (string.IsNullOrWhiteSpace(value) || value == "\u2014") return;
        CopyRequested?.Invoke(this, value);
        ShowToast($"Copied {value}");
    }

    [RelayCommand]
    private async Task ToggleHudAsync()
    {
        IsHudOpen = !IsHudOpen;
        if (!IsHudOpen) return;

        IsWhereLoading = true;
        try
        {
            var info = await _cli.GetWhereAsync();
            if (info != null)
            {
                AuthJsonPath = info.AuthJson ?? "\u2014";
                AccountsDirPath = info.AccountsDir ?? "\u2014";
                CodexBinaryPath = info.CodexBinary ?? "\u2014";
            }
        }
        catch (Exception ex)
        {
            ShowToast($"Path lookup failed: {ex.Message}");
        }
        finally
        {
            IsWhereLoading = false;
        }
    }

    // ── Core CLI Commands ────────────────────────────────────────────

    public async Task TransferAccountFileAsync(bool importing, string path)
    {
        if (IsBusy) return;
        IsBusy = true;
        HasStatusError = false;
        try
        {
            StatusText = importing ? "Importing accounts…" : "Exporting accounts…";
            var result = await _cli.RunCapturedAsync(importing ? "import" : "export", path);
            if (importing) await ReloadArchiveListAsync();
            StatusText = result.Trim();
        }
        finally
        {
            IsBusy = false;
        }
    }

    public async Task DeleteArchivesAsync(string[] fileNames)
    {
        if (IsBusy || fileNames.Length == 0) return;
        IsBusy = true;
        HasStatusError = false;
        try
        {
            StatusText = (await _cli.RunCapturedAsync("delete --yes --stdin",
                input: JsonSerializer.Serialize(fileNames))).Trim();
        }
        finally
        {
            try { await ReloadArchiveListAsync(); }
            finally { IsBusy = false; }
        }
    }

    private async Task ReloadArchiveListAsync(bool loadUsage = false)
    {
        var infos = await _cli.GetAccountsAsync();
        var previous = Accounts.ToLookup(a => a.ArchiveFileName ?? a.Name);
        Accounts = infos.Select(info =>
        {
            var existing = previous[info.ArchiveFileName ?? info.Name].FirstOrDefault();
            // Don't blank the charts or lose the user's place during a slow refresh.
            // A filename can be reused for a different login.
            var keepReading = existing is { HasUsage: true } && (existing.HasEmail || !loadUsage) &&
                string.Equals(existing.Email, info.Email, StringComparison.OrdinalIgnoreCase) &&
                string.IsNullOrWhiteSpace(info.Error);
            var account = keepReading
                ? existing!
                : new AccountViewModel { IsExpanded = existing?.IsExpanded ?? false };
            account.ApplyAccount(info);
            account.IsLoading = loadUsage;
            return account;
        }).ToArray();
        IsEmpty = Accounts.Count == 0;
        UpdateTelemetry();
        ApplyFilterAndSort();
    }

    [RelayCommand]
    private async Task RefreshAsync()
    {
        if (IsBusy) return;
        IsBusy = true;
        HasStatusError = false;
        StatusText = "Loading accounts…";

        try
        {
            await ReloadArchiveListAsync(loadUsage: true);

            if (IsEmpty)
            {
                StatusText = "No archived accounts";
                LastRefreshedText = $"Synced {DateTime.Now:HH:mm:ss}";
                return;
            }

            StatusText = "Fetching account usage…";

            // One CLI call for all accounts; awaits without blocking the UI thread.
            string? usageError = null;
            try
            {
                var usages = await _cli.GetUsageAsync();
                var byName = usages
                    .Where(u => u.Name != null)
                    .GroupBy(u => u.Name!)
                    .ToDictionary(g => g.Key, g => g.First());

                foreach (var vm in Accounts)
                {
                    if (vm.Name != null && byName.TryGetValue(vm.Name, out var u) &&
                        (string.IsNullOrEmpty(u.Email) || !vm.HasEmail ||
                         string.Equals(vm.Email, u.Email, StringComparison.OrdinalIgnoreCase)))
                        vm.ApplyUsage(u);
                    else if (!vm.HasError)
                        vm.ApplyUsage(new UsageInfo { Error = "No matching usage reading" });
                    vm.IsLoading = false;
                }
            }
            catch (Exception ex)
            {
                // Accounts loaded fine; usage fetch failed - keep the partial result
                // and say so. Swallowing this used to leave a Ready status with no bars.
                foreach (var vm in Accounts.Where(a => a.IsLoading))
                {
                    if (!vm.HasError) vm.ApplyUsage(new UsageInfo { Error = "Usage unavailable" });
                    vm.IsLoading = false;
                }
                usageError = ex.Message.Split('\n', 2)[0].Trim();
            }

            UpdateTelemetry();
            ApplyFilterAndSort();

            var loaded = Accounts.Count(a => a.HasUsage);
            if (loaded > 0) LastRefreshedText = $"Synced {DateTime.Now:HH:mm:ss}";
            HasStatusError = usageError != null || loaded == 0;
            StatusText = usageError != null ? $"Usage unavailable · {usageError}"
                : loaded == Accounts.Count ? "Ready"
                : $"Usage loaded for {loaded} of {Accounts.Count} accounts";
        }
        catch (Exception ex)
        {
            StatusText = $"Error: {ex.Message}";
            HasStatusError = true;
            IsEmpty = Accounts.Count == 0;
            UpdateTelemetry();
            ApplyFilterAndSort();
        }
        finally
        {
            IsBusy = false;
        }
    }

    [RelayCommand]
    private Task LoginAsync() => ChangeSessionAsync(signIn: true);

    [RelayCommand]
    private Task LogoutAsync() => ChangeSessionAsync(signIn: false);

    private async Task ChangeSessionAsync(bool signIn)
    {
        if (IsBusy) return;
        IsBusy = true;
        HasStatusError = false;
        StatusText = signIn
            ? "Starting Codex sign-in… Continue in your browser when it opens."
            : "Signing out of Codex…";
        try
        {
            if (signIn) await _cli.LoginAsync();
            else await _cli.LogoutAsync();
        }
        catch (Exception ex)
        {
            StatusText = signIn ? $"Login failed: {ex.Message}" : $"Logout failed: {ex.Message}";
            HasStatusError = true;
            return;
        }
        finally
        {
            IsBusy = false;
        }

        ShowToast(signIn ? "Signed in with Codex" : "Signed out of Codex");
        await RefreshAsync();
    }

    [RelayCommand]
    private async Task SwitchAsync(AccountViewModel? account)
    {
        if (IsBusy || account?.Name == null || account.IsActive) return;

        IsBusy = true;
        HasStatusError = false;
        StatusText = $"Switching to {account.Name}...";
        try
        {
            await _cli.SwitchAsync(account.Name);
            StatusText = $"Switched to {account.Name}.";
            ShowToast($"Switched to {account.Name}");
        }
        catch (Exception ex)
        {
            StatusText = $"Switch failed: {ex.Message}";
            HasStatusError = true;
            IsBusy = false;
            return;
        }

        IsBusy = false;
        await RefreshAsync();
    }

    [RelayCommand]
    private async Task UpdateAsync()
    {
        IsBusy = true;
        HasStatusError = false;
        StatusText = "Updating...";
        try
        {
            var (ok, msg) = await _cli.UpdateAsync(checkOnly: false);
            StatusText = ok ? "Update completed." : $"Update failed: {msg}";
            HasStatusError = !ok;
            if (ok) ShowToast("MultiCodexState updated!");
        }
        catch (Exception ex)
        {
            StatusText = $"Update error: {ex.Message}";
            HasStatusError = true;
        }
        finally
        {
            IsBusy = false;
        }

        if (!HasStatusError) await RefreshAsync();
    }

    [RelayCommand]
    private async Task CheckUpdateAsync()
    {
        StatusText = "Checking for updates...";
        HasStatusError = false;
        var (ok, msg) = await _cli.UpdateAsync(checkOnly: true);
        StatusText = ok ? msg : $"Check failed: {msg}";
        HasStatusError = !ok;
        if (ok) ShowToast("Update check complete");
    }

    // ── Internal Helpers ─────────────────────────────────────────────

    public void UpdateCountdowns()
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var readingsChanged = false;
        foreach (var account in Accounts)
            readingsChanged |= account.UpdateCountdowns(now);
        if (!readingsChanged) return;

        UpdateTelemetry();
        if (IsFilterHealthy || IsFilterAlerts) ApplyFilterAndSort();
    }

    private void UpdateTelemetry()
    {
        TotalCount = Accounts.Count;
        HealthyCount = Accounts.Count(a => a.IsHealthy);
        AlertCount = Accounts.Count(a => a.IsWarningOrExpired);

        ActiveAccount = Accounts.FirstOrDefault(a => a.IsActive);
        QuotaPlaceholder = ActiveAccount switch
        {
            null => "Switch to an archived account to see usage.",
            { IsLoading: true } => "Fetching usage…",
            { NoCapReported: true } => "No usage cap reported",
            _ => "Usage unavailable"
        };

        var creditAccounts = Accounts.Where(a => a.ResetCredits.HasValue).ToList();
        var earliest = creditAccounts.SelectMany(a => a.ResetCreditExpiries).Min(d => (DateTimeOffset?)d);
        NextCreditExpiryText = earliest == null ? null : $"Next expiry {earliest.Value.ToLocalTime():MM'/'dd}";
        if (creditAccounts.Count > 0)
        {
            var sum = creditAccounts.Sum(a => a.ResetCredits!.Value);
            TotalResetCreditsText = $"{sum:0.##}";
        }
        else
        {
            TotalResetCreditsText = "\u2014";
        }
    }

    private void ApplyFilterAndSort()
    {
        IEnumerable<AccountViewModel> query = Accounts;

        if (!string.IsNullOrWhiteSpace(SearchQuery))
        {
            var q = SearchQuery.Trim();
            query = query.Where(a =>
                (a.Name?.Contains(q, StringComparison.OrdinalIgnoreCase) ?? false) ||
                (a.Email?.Contains(q, StringComparison.OrdinalIgnoreCase) ?? false) ||
                (a.DisplayName?.Contains(q, StringComparison.OrdinalIgnoreCase) ?? false) ||
                (a.Plan?.Contains(q, StringComparison.OrdinalIgnoreCase) ?? false));
        }

        query = FilterMode switch
        {
            "active" => query.Where(a => a.IsActive),
            "healthy" => query.Where(a => a.IsHealthy),
            "alerts" => query.Where(a => a.IsWarningOrExpired),
            _ => query,
        };

        query = SortMode switch
        {
            "remaining" => query
                .OrderByDescending(a => a.IsActive)
                .ThenByDescending(a => a.BestRemainingPercent)
                .ThenBy(a => a.Name, StringComparer.OrdinalIgnoreCase),
            "name" => query
                .OrderBy(a => a.Name, StringComparer.OrdinalIgnoreCase),
            _ => query,
        };

        var filtered = query.ToArray();
        if (!FilteredAccounts.SequenceEqual(filtered))
            FilteredAccounts = filtered;

        IsFilterEmpty = Accounts.Count > 0 && FilteredAccounts.Count == 0;
    }

    private async void ShowToast(string message)
    {
        _toastCts?.Cancel();
        _toastCts?.Dispose();
        _toastCts = new CancellationTokenSource();
        var token = _toastCts.Token;

        ToastMessage = message;
        try
        {
            await Task.Delay(2400, token);
            if (!token.IsCancellationRequested)
                ToastMessage = null;
        }
        catch (TaskCanceledException)
        {
        }
    }
}
