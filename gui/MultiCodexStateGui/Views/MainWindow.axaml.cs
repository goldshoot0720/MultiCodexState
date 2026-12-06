using System;
using Avalonia.Controls;
using Avalonia.Input;
using Avalonia.Input.Platform;
using Avalonia.Interactivity;
using Avalonia.Platform.Storage;
using Avalonia.VisualTree;
using MultiCodexStateGui.ViewModels;

namespace MultiCodexStateGui.Views;

public partial class MainWindow : Window
{
    private MainViewModel? _subscribedVm;

    public MainWindow()
    {
        InitializeComponent();

        if (OperatingSystem.IsMacOS())
        {
            ExtendClientAreaToDecorationsHint = true;
            MacTrafficLightSpacer.Width = 74;
        }

        DataContextChanged += OnDataContextChanged;
    }

    private void OnDataContextChanged(object? sender, EventArgs e)
    {
        if (_subscribedVm != null)
            _subscribedVm.CopyRequested -= OnCopyRequested;

        _subscribedVm = DataContext as MainViewModel;
        if (_subscribedVm != null)
            _subscribedVm.CopyRequested += OnCopyRequested;
    }

    private async void OnCopyRequested(object? sender, string text)
    {
        var clipboard = GetTopLevel(this)?.Clipboard;
        if (clipboard != null)
            await clipboard.SetTextAsync(text);
    }

    private static readonly FilePickerFileType ZipType = new("ZIP archive") { Patterns = ["*.zip"] };

    private static readonly FilePickerFileType AccountBackupType = new("Codex backups (*.zip, *_auth.json)")
    {
        Patterns = ["*.zip", "*_auth.json"],
        AppleUniformTypeIdentifiers = ["public.zip-archive", "public.json"],
    };

    private async void OnExportZip(object? sender, RoutedEventArgs e) => await PickAccountFileAsync(false);

    private async void OnImportAccounts(object? sender, RoutedEventArgs e) => await PickAccountFileAsync(true);

    private async void OnDeleteArchives(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainViewModel vm || vm.IsBusy || vm.IsEmpty) return;
        try
        {
            var files = vm.Accounts.Select(a => a.ArchiveFileName).OfType<string>().ToArray();
            if (files.Length != vm.Accounts.Count)
                throw new InvalidOperationException("Update the MultiCodexState CLI to delete account archives.");
            var dialog = new DeleteArchivesWindow();
            dialog.SetFiles(files);
            var selected = await dialog.ShowDialog<string[]?>(this);
            if (selected is { Length: > 0 }) await vm.DeleteArchivesAsync(selected);
        }
        catch (Exception ex)
        {
            vm.HasStatusError = true;
            vm.StatusText = ex.Message;
        }
    }

    private async Task PickAccountFileAsync(bool importing)
    {
        if (DataContext is not MainViewModel vm || vm.IsBusy) return;
        try
        {
            using var file = importing
                ? (await StorageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
                {
                    Title = "Import Codex accounts from ZIP or *_auth.json", FileTypeFilter = [AccountBackupType],
                })).FirstOrDefault()
                : await StorageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
                {
                    Title = "Save account ZIP (contains sign-in credentials)",
                    SuggestedFileName = $"codex-accounts-{DateTime.Now:yyyyMMdd}.zip",
                    DefaultExtension = "zip", FileTypeChoices = [ZipType], ShowOverwritePrompt = true,
                });
            if (file == null) return;
            var path = file.TryGetLocalPath() ?? throw new IOException("Choose a local file.");
            await vm.TransferAccountFileAsync(importing, path);
        }
        catch (Exception ex)
        {
            vm.HasStatusError = true;
            vm.StatusText = ex.Message;
        }
    }

    private void OnHeaderPointerPressed(object? sender, PointerPressedEventArgs e)
    {
        if (e.Handled || !e.GetCurrentPoint(this).Properties.IsLeftButtonPressed)
            return;

        if (e.Source is Control c && c.FindAncestorOfType<Button>(includeSelf: true) != null)
            return;

        BeginMoveDrag(e);
    }
}
