using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Windows.Foundation;

namespace YunTodo.App.UI;

/// <summary>
/// Lightweight left-to-right wrapping panel for task metadata rows and desktop widget chips.
/// Skips collapsed children so conditional XAML metadata items never leave phantom gaps.
/// </summary>
public sealed class FlowWrapPanel : Panel
{
    public static readonly DependencyProperty HorizontalSpacingProperty = DependencyProperty.Register(
        nameof(HorizontalSpacing),
        typeof(double),
        typeof(FlowWrapPanel),
        new PropertyMetadata(0d, OnSpacingChanged));

    public static readonly DependencyProperty VerticalSpacingProperty = DependencyProperty.Register(
        nameof(VerticalSpacing),
        typeof(double),
        typeof(FlowWrapPanel),
        new PropertyMetadata(0d, OnSpacingChanged));

    public double HorizontalSpacing
    {
        get => (double)GetValue(HorizontalSpacingProperty);
        set => SetValue(HorizontalSpacingProperty, value);
    }

    public double VerticalSpacing
    {
        get => (double)GetValue(VerticalSpacingProperty);
        set => SetValue(VerticalSpacingProperty, value);
    }

    private static void OnSpacingChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        if (d is FlowWrapPanel panel)
            panel.InvalidateMeasure();
    }

    protected override Size MeasureOverride(Size availableSize)
    {
        var hSpacing = Math.Max(0d, HorizontalSpacing);
        var vSpacing = Math.Max(0d, VerticalSpacing);
        var maxLineWidth = double.IsInfinity(availableSize.Width) || double.IsNaN(availableSize.Width)
            ? double.PositiveInfinity
            : Math.Max(0d, availableSize.Width);
        var childConstraint = new Size(maxLineWidth, double.PositiveInfinity);

        double lineWidth = 0d;
        double lineHeight = 0d;
        double totalWidth = 0d;
        double totalHeight = 0d;
        var lineCount = 0;
        var hasLineItems = false;

        foreach (var child in Children)
        {
            if (child.Visibility == Visibility.Collapsed)
                continue;

            child.Measure(childConstraint);
            var desired = child.DesiredSize;
            var itemWidth = double.IsInfinity(maxLineWidth) ? desired.Width : Math.Min(desired.Width, maxLineWidth);
            var itemHeight = desired.Height;

            if (hasLineItems && lineWidth + hSpacing + itemWidth > maxLineWidth + 0.01d)
            {
                totalWidth = Math.Max(totalWidth, lineWidth);
                totalHeight += (lineCount > 0 ? vSpacing : 0d) + lineHeight;
                lineCount++;
                lineWidth = itemWidth;
                lineHeight = itemHeight;
            }
            else
            {
                lineWidth = hasLineItems ? lineWidth + hSpacing + itemWidth : itemWidth;
                lineHeight = Math.Max(lineHeight, itemHeight);
                hasLineItems = true;
            }
        }

        if (hasLineItems)
        {
            totalWidth = Math.Max(totalWidth, lineWidth);
            totalHeight += (lineCount > 0 ? vSpacing : 0d) + lineHeight;
        }

        var finalWidth = double.IsInfinity(maxLineWidth) ? totalWidth : Math.Min(totalWidth, maxLineWidth);
        return new Size(finalWidth, totalHeight);
    }

    protected override Size ArrangeOverride(Size finalSize)
    {
        var hSpacing = Math.Max(0d, HorizontalSpacing);
        var vSpacing = Math.Max(0d, VerticalSpacing);
        var maxLineWidth = double.IsInfinity(finalSize.Width) || double.IsNaN(finalSize.Width)
            ? double.PositiveInfinity
            : Math.Max(0d, finalSize.Width);

        var line = new List<(UIElement Child, double Width, double Height)>();
        double lineWidth = 0d;
        double lineHeight = 0d;
        double y = 0d;

        void FlushLine()
        {
            if (line.Count == 0)
                return;

            double x = 0d;
            foreach (var (child, width, height) in line)
            {
                var offsetY = Math.Max(0d, (lineHeight - height) / 2d);
                child.Arrange(new Rect(x, y + offsetY, width, height));
                x += width + hSpacing;
            }

            y += lineHeight + vSpacing;
            line.Clear();
            lineWidth = 0d;
            lineHeight = 0d;
        }

        foreach (var child in Children)
        {
            if (child.Visibility == Visibility.Collapsed)
                continue;

            var desired = child.DesiredSize;
            var itemWidth = double.IsInfinity(maxLineWidth) ? desired.Width : Math.Min(desired.Width, maxLineWidth);
            var itemHeight = desired.Height;

            if (line.Count > 0 && lineWidth + hSpacing + itemWidth > maxLineWidth + 0.01d)
            {
                FlushLine();
            }

            line.Add((child, itemWidth, itemHeight));
            lineWidth = line.Count == 1 ? itemWidth : lineWidth + hSpacing + itemWidth;
            lineHeight = Math.Max(lineHeight, itemHeight);
        }

        FlushLine();
        return finalSize;
    }
}
