using Windows.Foundation;
using Windows.Graphics.Imaging;
using Windows.Storage;
using Windows.Storage.Streams;
using YunleTodo.Core.Models;

namespace YunleTodo.App.UI;

internal sealed record PreparedSmartAddImage(
    string DataUrl,
    byte[] PreviewBytes,
    int Width,
    int Height,
    int SizeBytes,
    string Name);

internal static class SmartAddImageHelper
{
    public const long MaxSourceImageBytes = 20L * 1024 * 1024;
    public const uint MaxSourceDimension = 12_000;
    public const ulong MaxSourcePixels = 64_000_000;
    public const uint TargetMaxEdge = 1536;

    private static readonly HashSet<string> SupportedExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".jpg",
        ".jpeg",
        ".png",
        ".webp",
        ".bmp",
        ".gif",
        ".heic",
        ".heif",
    };

    private static readonly (uint MaxEdge, float[] Qualities)[] AttemptLadder =
    [
        (TargetMaxEdge, [0.85f, 0.72f, 0.58f]),
        (1024, [0.70f]),
        (768, [0.60f]),
    ];

    public static bool IsSupportedImageFileName(string? fileName)
    {
        if (string.IsNullOrWhiteSpace(fileName))
            return false;
        var ext = Path.GetExtension(fileName);
        return SupportedExtensions.Contains(ext);
    }

    public static async Task<PreparedSmartAddImage> PrepareFromFileAsync(
        StorageFile file,
        long? serverMaxBytes,
        CancellationToken cancellationToken)
    {
        if (!IsSupportedImageFileName(file.Name))
            throw new InvalidOperationException("仅支持常见的图片格式（JPG / PNG / WebP 等）");

        using var stream = await file.OpenReadAsync();
        return await PrepareFromStreamAsync(stream, file.Name, serverMaxBytes, cancellationToken);
    }

    public static async Task<PreparedSmartAddImage> PrepareFromStreamReferenceAsync(
        IRandomAccessStreamReference streamRef,
        string name,
        long? serverMaxBytes,
        CancellationToken cancellationToken)
    {
        using var stream = await streamRef.OpenReadAsync();
        return await PrepareFromStreamAsync(stream, name, serverMaxBytes, cancellationToken);
    }

    public static async Task<PreparedSmartAddImage> PrepareFromStreamAsync(
        IRandomAccessStream sourceStream,
        string name,
        long? serverMaxBytes,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        if (sourceStream.Size == 0)
            throw new InvalidOperationException("所选图片为空，请重新选择");
        if (sourceStream.Size > MaxSourceImageBytes)
            throw new InvalidOperationException("原图大小不能超过 20 MB");

        sourceStream.Seek(0);
        var decoder = await BitmapDecoder.CreateAsync(sourceStream);
        cancellationToken.ThrowIfCancellationRequested();

        var srcWidth = decoder.PixelWidth;
        var srcHeight = decoder.PixelHeight;
        if (srcWidth < 1 || srcHeight < 1)
            throw new InvalidOperationException("图片尺寸无效，请更换图片");
        if (srcWidth > MaxSourceDimension
            || srcHeight > MaxSourceDimension
            || (ulong)srcWidth * srcHeight > MaxSourcePixels)
        {
            throw new InvalidOperationException("图片分辨率过高，请裁切后再试");
        }

        var isSwapped = decoder.OrientedPixelWidth != decoder.PixelWidth
            || decoder.OrientedPixelHeight != decoder.PixelHeight;
        var effectiveMax = SmartAddImageOutputValidator.ResolveEffectiveMaxBytes(serverMaxBytes);
        var preferredMax = (long)(effectiveMax * 0.9);

        byte[]? bestBytes = null;
        int bestWidth = 0;
        int bestHeight = 0;

        foreach (var (maxEdge, qualities) in AttemptLadder)
        {
            cancellationToken.ThrowIfCancellationRequested();

            var longest = Math.Max(srcWidth, srcHeight);
            uint scaledUnorientedWidth;
            uint scaledUnorientedHeight;
            if (longest > maxEdge)
            {
                var scale = (double)maxEdge / longest;
                scaledUnorientedWidth = Math.Max(1u, (uint)Math.Round(srcWidth * scale));
                scaledUnorientedHeight = Math.Max(1u, (uint)Math.Round(srcHeight * scale));
            }
            else
            {
                scaledUnorientedWidth = srcWidth;
                scaledUnorientedHeight = srcHeight;
            }

            var transform = new BitmapTransform
            {
                ScaledWidth = scaledUnorientedWidth,
                ScaledHeight = scaledUnorientedHeight,
                InterpolationMode = BitmapInterpolationMode.Fant,
            };

            var pixelProvider = await decoder.GetPixelDataAsync(
                BitmapPixelFormat.Bgra8,
                BitmapAlphaMode.Premultiplied,
                transform,
                ExifOrientationMode.RespectExifOrientation,
                ColorManagementMode.DoNotColorManage);
            cancellationToken.ThrowIfCancellationRequested();

            var pixels = pixelProvider.DetachPixelData();
            FlattenPremultipliedOntoWhite(pixels);

            var outWidth = isSwapped ? scaledUnorientedHeight : scaledUnorientedWidth;
            var outHeight = isSwapped ? scaledUnorientedWidth : scaledUnorientedHeight;

            foreach (var quality in qualities)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var encoded = await EncodeJpegAsync(pixels, outWidth, outHeight, quality, cancellationToken);
                if (bestBytes is null || encoded.Length < bestBytes.Length)
                {
                    bestBytes = encoded;
                    bestWidth = (int)outWidth;
                    bestHeight = (int)outHeight;
                }
                if (encoded.Length <= preferredMax)
                    return BuildResult(encoded, bestWidth, bestHeight, name);
            }
        }

        if (bestBytes is not null && bestBytes.Length <= effectiveMax)
            return BuildResult(bestBytes, bestWidth, bestHeight, name);

        throw new InvalidOperationException("图片压缩后仍超出上传限制，请裁剪或更换较小的图片");
    }

    private static void FlattenPremultipliedOntoWhite(byte[] pixels)
    {
        for (var i = 0; i + 3 < pixels.Length; i += 4)
        {
            var alpha = pixels[i + 3];
            if (alpha < 255)
            {
                var bg = 255 - alpha;
                pixels[i] = (byte)Math.Min(255, pixels[i] + bg);
                pixels[i + 1] = (byte)Math.Min(255, pixels[i + 1] + bg);
                pixels[i + 2] = (byte)Math.Min(255, pixels[i + 2] + bg);
                pixels[i + 3] = 255;
            }
        }
    }

    private static async Task<byte[]> EncodeJpegAsync(
        byte[] bgraPixels,
        uint width,
        uint height,
        float quality,
        CancellationToken cancellationToken)
    {
        using var memStream = new InMemoryRandomAccessStream();
        var options = new BitmapPropertySet();
        options.Add("ImageQuality", new BitmapTypedValue(quality, PropertyType.Single));

        var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.JpegEncoderId, memStream, options);
        encoder.SetPixelData(
            BitmapPixelFormat.Bgra8,
            BitmapAlphaMode.Ignore,
            width,
            height,
            96,
            96,
            bgraPixels);
        await encoder.FlushAsync();
        cancellationToken.ThrowIfCancellationRequested();

        if (memStream.Size == 0 || memStream.Size > int.MaxValue)
            throw new InvalidOperationException("图片编码失败，请重试");

        memStream.Seek(0);
        var bytes = new byte[memStream.Size];
        using var readerStream = memStream.AsStreamForRead();
        await readerStream.ReadExactlyAsync(bytes, cancellationToken);
        return bytes;
    }

    private static PreparedSmartAddImage BuildResult(byte[] jpegBytes, int width, int height, string name) =>
        new(
            DataUrl: $"data:image/jpeg;base64,{Convert.ToBase64String(jpegBytes)}",
            PreviewBytes: jpegBytes,
            Width: width,
            Height: height,
            SizeBytes: jpegBytes.Length,
            Name: string.IsNullOrWhiteSpace(name) ? "image.jpg" : name);
}
