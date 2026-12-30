using System;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;

public class WpfTestWindow : Window
{
    private int clicks;
    private Label counter;

    public WpfTestWindow()
    {
        Title = "DeskPilot WPF Test Window";
        ShowActivated = false;
        WindowStartupLocation = WindowStartupLocation.Manual;
        Left = 140;
        Top = 140;
        Width = 560;
        Height = 240;

        var panel = new StackPanel { Margin = new Thickness(20) };

        var input = new TextBox { Text = "initial", Margin = new Thickness(0, 0, 0, 8) };
        AutomationProperties.SetAutomationId(input, "InputBox");
        AutomationProperties.SetName(input, "InputBox");

        var secret = new PasswordBox { Password = "secret123", Margin = new Thickness(0, 0, 0, 8) };
        AutomationProperties.SetAutomationId(secret, "SecretBox");
        AutomationProperties.SetName(secret, "SecretBox");

        var buttons = new StackPanel { Orientation = Orientation.Horizontal };
        var click = new Button { Content = "Click Me", Width = 120, Margin = new Thickness(0, 0, 10, 0) };
        AutomationProperties.SetName(click, "Click Me");
        var self = new Button { Content = "Steal Focus", Width = 140 };
        AutomationProperties.SetName(self, "Steal Focus");
        counter = new Label { Content = "Clicks: 0", Margin = new Thickness(16, 8, 0, 0) };
        AutomationProperties.SetName(counter, "Counter");

        click.Click += (s, e) => { clicks++; counter.Content = "Clicks: " + clicks; };
        self.Click += (s, e) => { clicks++; counter.Content = "Clicks: " + clicks; Activate(); };

        buttons.Children.Add(click);
        buttons.Children.Add(self);
        buttons.Children.Add(counter);
        panel.Children.Add(input);
        panel.Children.Add(secret);
        panel.Children.Add(buttons);
        Content = panel;
    }

    [STAThread]
    public static void Main()
    {
        var app = new Application();
        app.Run(new WpfTestWindow());
    }
}
