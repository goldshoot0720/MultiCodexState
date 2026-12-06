using Avalonia.Controls;
using Avalonia.Interactivity;

namespace MultiCodexStateGui.Views;

public partial class DeleteArchivesWindow : Window
{
    private readonly HashSet<string> _selected = new(StringComparer.Ordinal);

    public DeleteArchivesWindow() => InitializeComponent();

    public void SetFiles(IEnumerable<string> files)
    {
        foreach (var file in files)
        {
            var choice = new CheckBox { Content = file };
            choice.IsCheckedChanged += (_, _) =>
            {
                if (choice.IsChecked == true) _selected.Add(file);
                else _selected.Remove(file);
                DeleteButton.IsEnabled = _selected.Count > 0;
                DeleteButton.Content = _selected.Count == 0 ? "Delete selected" : $"Delete selected ({_selected.Count})";
            };
            FileChoices.Children.Add(choice);
        }
    }

    private void OnCancel(object? sender, RoutedEventArgs e) => Close();
    private void OnDelete(object? sender, RoutedEventArgs e) => Close(_selected.ToArray());
}
