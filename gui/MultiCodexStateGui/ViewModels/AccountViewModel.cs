using System.Globalization;
using CommunityToolkit.Mvvm.ComponentModel;
using MultiCodexStateGui.Models;

namespace MultiCodexStateGui.ViewModels;

public sealed record ModelUsageChip(string Model, string PercentText);

/// <summary>
/// Per-account display item that merges <see cref="AccountInfo"/> and
/// <see cref="UsageInfo"/> into observable, UI-friendly properties.
/// </summary>
public partial class AccountViewModel : ObservableObject
{
    // ── Raw identity ────────────────────────────────────────────────

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(HasDisplayName))]
    [NotifyPropertyChangedFor(nameof(AvatarText))]
    [NotifyPropertyChangedFor(nameof(AvatarTone))]
    [NotifyPropertyChangedFor(nameof(ArchiveLabel))]
    private string? _name;

    public string? ArchiveFileName { get; private set; }
    public string? ArchiveLabel => ArchiveFileName ?? Name;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(HasEmail))]
    [NotifyPropertyChangedFor(nameof(HasDisplayName))]
    [NotifyPropertyChangedFor(nameof(AvatarText))]
    private string? _email;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(HasDisplayName))]
    [NotifyPropertyChangedFor(nameof(AvatarText))]
    private string? _displayName;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(HasPlan))]
    [NotifyPropertyChangedFor(nameof(PlanDisplay))]
    private string? _plan;

    // ── Token status ────────────────────────────────────────────────

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(StatusDisplay))]
    [NotifyPropertyChangedFor(nameof(IsWarningOrExpired))]
    [NotifyPropertyChangedFor(nameof(IsHealthy))]
    [NotifyPropertyChangedFor(nameof(IsTokenWarning))]
    [NotifyPropertyChangedFor(nameof(AlertLabel))]
    private string? _status = "unknown";

    [ObservableProperty]
    private bool _isActive;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(ExpiryText))]
    [NotifyPropertyChangedFor(nameof(HasExpiry))]
    private long? _expiresAt;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(ErrorMaxLines))]
    private bool _isExpanded;

    public int ErrorMaxLines => IsExpanded ? 0 : 2;

    public string AvatarText
    {
        get
        {
            var source = (HasDisplayName ? DisplayName : Name)?.Trim();
            if (string.IsNullOrEmpty(source)) return "?";
            var parts = source.Split([' ', '.', '-', '_'], StringSplitOptions.RemoveEmptyEntries);
            var initials = parts.Length < 2 ? StringInfo.GetNextTextElement(source) :
                StringInfo.GetNextTextElement(parts[0]) + StringInfo.GetNextTextElement(parts[^1]);
            return initials.ToUpperInvariant();
        }
    }

    // Keep the same tint across refreshes, searches and changes in sort order.
    public string AvatarTone => (Name ?? "").Aggregate(0, (n, c) => (n * 31 + c) % 5).ToString(CultureInfo.InvariantCulture);

    // ── Rate-limit windows ──────────────────────────────────────────

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(HasWindows))]
    private IReadOnlyList<WindowViewModel> _windows = [];

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(HasModelUsage))]
    private IReadOnlyList<ModelUsageChip> _modelUsageItems = [];

    // ── Plan-level state ────────────────────────────────────────────

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(UsageNote))]
    [NotifyPropertyChangedFor(nameof(HasUsageNote))]
    private bool _noCapReported;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(HasLimitReached))]
    [NotifyPropertyChangedFor(nameof(IsWarningOrExpired))]
    [NotifyPropertyChangedFor(nameof(AlertLabel))]
    private bool? _limitReached;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(CreditsText))]
    [NotifyPropertyChangedFor(nameof(HasCredits))]
    [NotifyPropertyChangedFor(nameof(ApproxMessagesText))]
    [NotifyPropertyChangedFor(nameof(HasApproxMessages))]
    private CreditsInfo? _credits;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(CreditsText))]
    [NotifyPropertyChangedFor(nameof(HasCredits))]
    [NotifyPropertyChangedFor(nameof(HasResetCredits))]
    [NotifyPropertyChangedFor(nameof(ResetCreditExpiryText))]
    private double? _resetCredits;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(ResetCreditExpiryText))]
    [NotifyPropertyChangedFor(nameof(ResetCreditDetails))]
    [NotifyPropertyChangedFor(nameof(HasResetCreditExpiries))]
    private IReadOnlyList<DateTimeOffset> _resetCreditExpiries = [];

    public bool HasResetCredits => ResetCredits > 0;
    public bool HasResetCreditExpiries => ResetCreditExpiries.Count > 0;

    public string ResetCreditExpiryText => ResetCreditExpiries.Count == 0
        ? "Expiry unavailable"
        : $"{(ResetCredits > 1 ? "Next" : "Expires")} {ResetCreditExpiries[0].ToLocalTime():MM'/'dd HH':'mm}";

    public string ResetCreditDetails => string.Join(Environment.NewLine, ResetCreditExpiries.Select(
        date => $"Reset credit expires {date.ToLocalTime():yyyy'/'MM'/'dd HH':'mm 'UTC'zzz}"));

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(HasError))]
    [NotifyPropertyChangedFor(nameof(IsWarningOrExpired))]
    [NotifyPropertyChangedFor(nameof(AlertLabel))]
    [NotifyPropertyChangedFor(nameof(QuotaUnavailable))]
    [NotifyPropertyChangedFor(nameof(ShowFetchingUsage))]
    private string? _error;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(QuotaUnavailable))]
    [NotifyPropertyChangedFor(nameof(ShowFetchingUsage))]
    private bool _isLoading;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(QuotaUnavailable))]
    [NotifyPropertyChangedFor(nameof(ShowFetchingUsage))]
    private bool _hasUsage;

    public bool QuotaUnavailable => !IsLoading && !HasUsage && !HasError;
    public bool ShowFetchingUsage => IsLoading && !HasUsage && !HasError;
    public string AlertLabel => IsTokenWarning ? StatusDisplay :
        HasLimitReached ? "Limit reached" : HasError ? "Usage error" : "";

    public string StatusDisplay => string.IsNullOrWhiteSpace(Status) ? "Unknown" :
        char.ToUpperInvariant(Status[0]) + Status[1..];

    public bool IsHealthy => string.Equals(Status, "valid", StringComparison.OrdinalIgnoreCase);

    public bool IsWarningOrExpired => HasError || HasLimitReached || IsTokenWarning;

    public bool IsTokenWarning =>
        string.Equals(Status, "expiring", StringComparison.OrdinalIgnoreCase) ||
        string.Equals(Status, "expired", StringComparison.OrdinalIgnoreCase) ||
        string.Equals(Status, "invalid", StringComparison.OrdinalIgnoreCase);

    public bool HasEmail => !string.IsNullOrWhiteSpace(Email);

    public bool HasDisplayName =>
        !string.IsNullOrWhiteSpace(DisplayName) &&
        !string.Equals(DisplayName.Trim(), Email?.Trim(), StringComparison.OrdinalIgnoreCase) &&
        !string.Equals(DisplayName.Trim(), Name?.Trim(), StringComparison.OrdinalIgnoreCase);

    public bool HasPlan => !string.IsNullOrWhiteSpace(Plan);

    public string PlanDisplay => string.IsNullOrWhiteSpace(Plan) ? string.Empty : Plan.Trim().ToUpperInvariant();

    public bool HasExpiry => ExpiresAt != null;

    /// <summary>
    /// Compact token expiry for the status column.
    /// </summary>
    public string ExpiryText
    {
        get
        {
            if (ExpiresAt == null) return string.Empty;
            var ms = ExpiresAt.Value - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (ms <= 0)
            {
                var m = -ms / 60_000;
                if (m == 0) return "Just expired";
                if (m >= 1440) return $"Expired {m / 1440}d ago";
                return m < 60 ? $"Expired {m}m ago" : $"Expired {m / 60}h ago";
            }
            if (ms < 60_000) return "Expires in <1m";
            var secs = ms / 1000;
            var h = secs / 3600;
            var mm = (secs % 3600) / 60;
            if (h >= 24) return $"Expires in {h / 24}d {h % 24}h";
            if (h > 0) return $"Expires in {h}h {mm}m";
            return $"Expires in {mm}m";
        }
    }

    public bool UpdateCountdowns(long now)
    {
        var before = Status;
        if (ExpiresAt is long expiry)
        {
            // Match tokenStatus's two-minute warning without contacting the CLI.
            if (Status is "valid" or "expiring")
                Status = expiry <= now ? "expired" : expiry - now <= 120_000 ? "expiring" : "valid";
            OnPropertyChanged(nameof(ExpiryText));
        }
        foreach (var window in Windows) window.UpdateCountdown();
        // Several credits can expire together while the dashboard is open.
        var expired = ResetCreditExpiries.TakeWhile(date => date.ToUnixTimeMilliseconds() <= now).Count();
        if (expired > 0)
        {
            ResetCreditExpiries = ResetCreditExpiries.Skip(expired).ToArray();
            ResetCredits -= expired;
            return true;
        }
        return before != Status;
    }

    public bool HasWindows => Windows.Count > 0;

    public bool HasModelUsage => ModelUsageItems.Count > 0;

    public bool HasLimitReached => LimitReached == true;

    public bool HasError => !string.IsNullOrWhiteSpace(Error);

    /// <summary>
    /// Includes reset credits even when the balance is absent.
    /// </summary>
    public string CreditsText
    {
        get
        {
            var bits = new List<string>();
            if (Credits?.Unlimited == true) bits.Add("unlimited credits");
            else if (Credits?.HasCredits == true) bits.Add("credits available");
            if (Credits?.Balance != null) bits.Add($"balance {Credits.Balance.Value:0.##}");
            if (ResetCredits != null) bits.Add($"{ResetCredits.Value:0.##} reset {(ResetCredits == 1 ? "credit" : "credits")}");
            return string.Join(" \u00B7 ", bits);
        }
    }

    public bool HasCredits => CreditsText.Length > 0;

    public string ApproxMessagesText =>
        Credits?.ApproxLocalMessages != null
            ? $"~{Credits.ApproxLocalMessages.Value:0} local msgs"
            : string.Empty;

    public bool HasApproxMessages => Credits?.ApproxLocalMessages != null;

    public string UsageNote =>
        NoCapReported ? "No usage cap reported" : string.Empty;

    public bool HasUsageNote => NoCapReported;

    /// <summary>
    /// Lowest remaining percentage across reported windows, used when sorting by remaining capacity.
    /// </summary>
    public double BestRemainingPercent => Windows.Min(w => w.RemainingPercent) ?? -1;

    // ── Update from CLI JSON models ─────────────────────────────────

    public void ApplyAccount(AccountInfo info)
    {
        Name = info.Name;
        ArchiveFileName = info.ArchiveFileName;
        OnPropertyChanged(nameof(ArchiveLabel));
        Email = info.Email;
        DisplayName = info.DisplayName;
        if (!HasUsage) Plan = info.Plan;
        Status = info.Status ?? "unknown";
        IsActive = info.IsActive;
        ExpiresAt = info.ExpiresAt;

        // list --json reports a broken archive as error + status "invalid";
        // surface it so the row explains itself instead of just going red.
        if (!string.IsNullOrWhiteSpace(info.Error)) Error = info.Error;
    }

    public void ApplyUsage(UsageInfo info)
    {
        HasUsage = info.Ok;
        Error = info.Ok ? null : info.Error ?? "Quota unavailable";
        if (info.Ok)
        {
            Plan = info.PlanType ?? Plan;
            if (info.Status != null)
            {
                Status = info.Status;
                ExpiresAt = info.ExpiresAt;
            }
        }
        LimitReached = info.Ok ? info.LimitReached : null;
        NoCapReported = info.Ok && (info.NoCapReported || info.Windows is not { Count: > 0 });
        Credits = info.Ok ? info.Credits : null;
        ResetCredits = info.Ok ? info.ResetCredits : null;
        ResetCreditExpiries = HasResetCredits && info.ResetCreditExpiries != null
            ? info.ResetCreditExpiries
                .Where(ms => ms > 0 && ms <= DateTimeOffset.MaxValue.ToUnixTimeMilliseconds())
                .Order().Take((int)ResetCredits!.Value)
                .Select(DateTimeOffset.FromUnixTimeMilliseconds).ToArray()
            : [];

        Windows = info.Ok && info.Windows != null
            ? info.Windows.Select(w => new WindowViewModel(w, info.NoCapReported)).ToArray()
            : [];
        ModelUsageItems = info.Ok && info.ModelUsage != null
            ? info.ModelUsage.Select(pair => new ModelUsageChip(pair.Key, $"{pair.Value:0.#}%")).ToArray()
            : [];
    }
}
