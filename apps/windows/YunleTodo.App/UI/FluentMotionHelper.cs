using System.Numerics;
using Microsoft.UI.Composition;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Hosting;
using Microsoft.UI.Xaml.Media;
using Windows.UI.ViewManagement;

namespace YunleTodo.App.UI;

/// <summary>
/// GPU-composited Windows 11 Fluent motion transitions using Microsoft.UI.Composition.
/// Respects system animation preferences and never mutates layout properties.
/// </summary>
public static class FluentMotionHelper
{
    private static readonly UISettings? UiSettings = TryCreateUiSettings();

    public static bool IsAnimationsEnabled()
    {
        try
        {
            return UiSettings?.AnimationsEnabled ?? false;
        }
        catch
        {
            return false;
        }
    }

    public static void EnsureTranslationEnabled(UIElement? element)
    {
        if (element is null)
            return;

        try
        {
            ElementCompositionPreview.SetIsTranslationEnabled(element, true);
        }
        catch
        {
            // Ignore in headless or unsupported environments.
        }
    }

    public static void AnimateViewEntrance(
        UIElement contentHost,
        FrameworkElement? headerIconBadge,
        UIElement? headerTextStack)
    {
        try
        {
            if (!IsAnimationsEnabled())
            {
                ResetEntranceVisual(contentHost);
                if (headerIconBadge is not null)
                    ResetScaleAndOpacity(headerIconBadge);
                if (headerTextStack is not null)
                    ResetEntranceVisual(headerTextStack);
                return;
            }

            StartSlideFadeIn(contentHost, offsetY: 12f, fadeMs: 170, moveMs: 210);

            if (headerIconBadge is not null)
            {
                var badgeVisual = ElementCompositionPreview.GetElementVisual(headerIconBadge);
                var compositor = badgeVisual.Compositor;
                var easing = CreateFluentDecelerate(compositor);

                var cx = (float)(headerIconBadge.ActualWidth > 0 ? headerIconBadge.ActualWidth / 2.0 : 20.0);
                var cy = (float)(headerIconBadge.ActualHeight > 0 ? headerIconBadge.ActualHeight / 2.0 : 20.0);
                badgeVisual.CenterPoint = new Vector3(cx, cy, 0f);

                var scaleAnim = compositor.CreateVector3KeyFrameAnimation();
                scaleAnim.InsertKeyFrame(0f, new Vector3(0.88f, 0.88f, 1f));
                scaleAnim.InsertKeyFrame(1f, Vector3.One, easing);
                scaleAnim.Duration = TimeSpan.FromMilliseconds(180);

                var opacityAnim = compositor.CreateScalarKeyFrameAnimation();
                opacityAnim.InsertKeyFrame(0f, 0.5f);
                opacityAnim.InsertKeyFrame(1f, 1f, easing);
                opacityAnim.Duration = TimeSpan.FromMilliseconds(150);

                badgeVisual.StartAnimation("Scale", scaleAnim);
                badgeVisual.StartAnimation("Opacity", opacityAnim);
            }

            if (headerTextStack is not null)
                StartSlideFadeIn(headerTextStack, offsetY: 6f, fadeMs: 150, moveMs: 180);
        }
        catch
        {
            // Non-critical visual polish; ignore composition failures.
        }
    }

    public static void AnimateTintCrossFade(
        Border previousLayer,
        Border currentLayer,
        Brush? previousBrush,
        Brush nextBrush)
    {
        if (ReferenceEquals(previousBrush, nextBrush))
            return;

        try
        {
            var prevVisual = ElementCompositionPreview.GetElementVisual(previousLayer);
            var currVisual = ElementCompositionPreview.GetElementVisual(currentLayer);

            if (!IsAnimationsEnabled() || previousBrush is null)
            {
                prevVisual.StopAnimation("Opacity");
                prevVisual.Opacity = 0f;
                previousLayer.Background = null;

                currVisual.StopAnimation("Opacity");
                currVisual.Opacity = 1f;
                currentLayer.Background = nextBrush;
                return;
            }

            var previousStartOpacity = Math.Clamp(currVisual.Opacity, 0f, 1f);
            previousLayer.Background = previousBrush;
            currentLayer.Background = nextBrush;

            var compositor = currVisual.Compositor;
            var easing = CreateFluentDecelerate(compositor);

            var fadeOutPrev = compositor.CreateScalarKeyFrameAnimation();
            fadeOutPrev.InsertKeyFrame(0f, previousStartOpacity);
            fadeOutPrev.InsertKeyFrame(1f, 0f, easing);
            fadeOutPrev.Duration = TimeSpan.FromMilliseconds(220);

            var fadeInCurr = compositor.CreateScalarKeyFrameAnimation();
            fadeInCurr.InsertKeyFrame(0f, 0f);
            fadeInCurr.InsertKeyFrame(1f, 1f, easing);
            fadeInCurr.Duration = TimeSpan.FromMilliseconds(240);

            prevVisual.StartAnimation("Opacity", fadeOutPrev);
            currVisual.StartAnimation("Opacity", fadeInCurr);
        }
        catch
        {
            try
            {
                ElementCompositionPreview.GetElementVisual(previousLayer).Opacity = 0f;
                ElementCompositionPreview.GetElementVisual(currentLayer).Opacity = 1f;
            }
            catch
            {
            }
            previousLayer.Background = null;
            currentLayer.Background = nextBrush;
        }
    }

    public static void AnimateNavIndicatorIn(Border indicator)
    {
        try
        {
            var visual = ElementCompositionPreview.GetElementVisual(indicator);
            if (!IsAnimationsEnabled())
            {
                visual.StopAnimation("Scale");
                visual.StopAnimation("Opacity");
                visual.Scale = Vector3.One;
                visual.Opacity = 1f;
                return;
            }

            var compositor = visual.Compositor;
            var easing = CreateFluentDecelerate(compositor);

            var width = indicator.ActualWidth > 0
                ? indicator.ActualWidth
                : (indicator.Width > 0 ? indicator.Width : 3.0);
            var height = indicator.ActualHeight > 0
                ? indicator.ActualHeight
                : (indicator.Height > 0 ? indicator.Height : 16.0);
            visual.CenterPoint = new Vector3((float)(width / 2.0), (float)(height / 2.0), 0f);

            var scaleAnim = compositor.CreateVector3KeyFrameAnimation();
            scaleAnim.InsertKeyFrame(0f, new Vector3(1f, 0.25f, 1f));
            scaleAnim.InsertKeyFrame(1f, Vector3.One, easing);
            scaleAnim.Duration = TimeSpan.FromMilliseconds(170);

            var opacityAnim = compositor.CreateScalarKeyFrameAnimation();
            opacityAnim.InsertKeyFrame(0f, 0f);
            opacityAnim.InsertKeyFrame(1f, 1f, easing);
            opacityAnim.Duration = TimeSpan.FromMilliseconds(120);

            visual.StartAnimation("Scale", scaleAnim);
            visual.StartAnimation("Opacity", opacityAnim);
        }
        catch
        {
            // Ignore composition failures.
        }
    }

    public static void AnimateInspector(UIElement pane, bool opening, bool reversing = false, Action? completed = null)
    {
        try
        {
            if (!IsAnimationsEnabled())
            {
                ResetEntranceVisual(pane);
                completed?.Invoke();
                return;
            }

            var visual = ElementCompositionPreview.GetElementVisual(pane);
            var compositor = visual.Compositor;
            var easing = opening ? CreateFluentDecelerate(compositor)
                : compositor.CreateCubicBezierEasingFunction(new Vector2(0.7f, 0f), new Vector2(1f, 0.5f));
            var move = compositor.CreateVector3KeyFrameAnimation();
            var fade = compositor.CreateScalarKeyFrameAnimation();
            var offset = new Vector3(56f, 0f, 0f);
            // Omit initial keyframes on reversal to start at the current animated values.
            if (opening && !reversing)
            {
                move.InsertKeyFrame(0f, offset);
                fade.InsertKeyFrame(0f, 0f);
            }
            move.InsertKeyFrame(1f, opening ? Vector3.Zero : offset, easing);
            fade.InsertKeyFrame(1f, opening ? 1f : 0f, easing);
            move.Duration = TimeSpan.FromMilliseconds(opening ? 220 : 150);
            fade.Duration = TimeSpan.FromMilliseconds(opening ? 170 : 150);

            var batch = completed is null ? null : compositor.CreateScopedBatch(CompositionBatchTypes.Animation);
            try
            {
                if (batch is not null)
                    batch.Completed += (_, _) => completed?.Invoke();
                visual.StartAnimation("Translation", move);
                visual.StartAnimation("Opacity", fade);
            }
            finally
            {
                batch?.End();
            }
        }
        catch
        {
            // A composition failure must never leave an invisible pane occupying space.
            try { ResetEntranceVisual(pane); } catch { }
            completed?.Invoke();
        }
    }

    public static void AnimateWidgetContentSwitch(UIElement contentHost, FrameworkElement? headerBadge)
    {
        try
        {
            if (!IsAnimationsEnabled())
            {
                ResetEntranceVisual(contentHost);
                if (headerBadge is not null)
                    ResetScaleAndOpacity(headerBadge);
                return;
            }

            StartSlideFadeIn(contentHost, offsetY: 8f, fadeMs: 150, moveMs: 170);

            if (headerBadge is not null)
            {
                var badgeVisual = ElementCompositionPreview.GetElementVisual(headerBadge);
                var compositor = badgeVisual.Compositor;
                var easing = CreateFluentDecelerate(compositor);

                var cx = (float)(headerBadge.ActualWidth > 0 ? headerBadge.ActualWidth / 2.0 : 13.0);
                var cy = (float)(headerBadge.ActualHeight > 0 ? headerBadge.ActualHeight / 2.0 : 13.0);
                badgeVisual.CenterPoint = new Vector3(cx, cy, 0f);

                var scaleAnim = compositor.CreateVector3KeyFrameAnimation();
                scaleAnim.InsertKeyFrame(0f, new Vector3(0.90f, 0.90f, 1f));
                scaleAnim.InsertKeyFrame(1f, Vector3.One, easing);
                scaleAnim.Duration = TimeSpan.FromMilliseconds(160);
                badgeVisual.StartAnimation("Scale", scaleAnim);
            }
        }
        catch
        {
            // Ignore composition failures.
        }
    }

    private static void StartSlideFadeIn(UIElement element, float offsetY, int fadeMs, int moveMs)
    {
        ElementCompositionPreview.SetIsTranslationEnabled(element, true);
        var visual = ElementCompositionPreview.GetElementVisual(element);
        var compositor = visual.Compositor;
        var easing = CreateFluentDecelerate(compositor);

        var moveAnim = compositor.CreateVector3KeyFrameAnimation();
        moveAnim.InsertKeyFrame(0f, new Vector3(0f, offsetY, 0f));
        moveAnim.InsertKeyFrame(1f, Vector3.Zero, easing);
        moveAnim.Duration = TimeSpan.FromMilliseconds(moveMs);

        var opacityAnim = compositor.CreateScalarKeyFrameAnimation();
        opacityAnim.InsertKeyFrame(0f, 0f);
        opacityAnim.InsertKeyFrame(1f, 1f, easing);
        opacityAnim.Duration = TimeSpan.FromMilliseconds(fadeMs);

        visual.StartAnimation("Translation", moveAnim);
        visual.StartAnimation("Opacity", opacityAnim);
    }

    private static void ResetEntranceVisual(UIElement element)
    {
        ElementCompositionPreview.SetIsTranslationEnabled(element, true);
        var visual = ElementCompositionPreview.GetElementVisual(element);
        visual.StopAnimation("Opacity");
        visual.StopAnimation("Translation");
        visual.StopAnimation("Scale");
        visual.Opacity = 1f;
        visual.Scale = Vector3.One;
        visual.Properties.InsertVector3("Translation", Vector3.Zero);
    }

    private static void ResetScaleAndOpacity(UIElement element)
    {
        var visual = ElementCompositionPreview.GetElementVisual(element);
        visual.StopAnimation("Opacity");
        visual.StopAnimation("Scale");
        visual.Opacity = 1f;
        visual.Scale = Vector3.One;
    }

    private static CubicBezierEasingFunction CreateFluentDecelerate(Compositor compositor) =>
        compositor.CreateCubicBezierEasingFunction(new Vector2(0.1f, 0.9f), new Vector2(0.2f, 1.0f));

    private static UISettings? TryCreateUiSettings()
    {
        try
        {
            return new UISettings();
        }
        catch
        {
            return null;
        }
    }
}
