package `fun`.yunle.todo.data

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.media.ExifInterface
import android.net.Uri
import android.util.Base64
import `fun`.yunle.todo.auth.AuthStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import kotlin.math.max
import kotlin.math.roundToInt

data class PreparedSmartAddImage(
    val dataUrl: String,
    val previewBytes: ByteArray,
    val width: Int,
    val height: Int,
    val sizeBytes: Int,
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is PreparedSmartAddImage) return false
        return dataUrl == other.dataUrl && width == other.width && height == other.height && sizeBytes == other.sizeBytes
    }

    override fun hashCode(): Int {
        var result = dataUrl.hashCode()
        result = 31 * result + width
        result = 31 * result + height
        result = 31 * result + sizeBytes
        return result
    }
}

internal data class SmartAddImageTicket(
    val epoch: Int,
    val uid: String,
    val sessionId: String?,
)

internal class SmartAddImageCoordinator {
    var epoch: Int = 0
        private set
    var isProcessing: Boolean = false
        private set
    var attachedImage: PreparedSmartAddImage? = null
        private set
    var attachedImageName: String = ""
        private set

    fun beginAcquisition(uid: String, sessionId: String?): SmartAddImageTicket {
        epoch += 1
        isProcessing = true
        return SmartAddImageTicket(epoch = epoch, uid = uid, sessionId = sessionId)
    }

    fun isValid(ticket: SmartAddImageTicket, currentUid: String?, currentSessionId: String?): Boolean =
        ticket.epoch == epoch && currentUid == ticket.uid && currentSessionId == ticket.sessionId

    fun complete(
        ticket: SmartAddImageTicket,
        image: PreparedSmartAddImage,
        name: String,
        currentUid: String?,
        currentSessionId: String?,
    ): Boolean {
        if (!isValid(ticket, currentUid, currentSessionId)) {
            return false
        }
        attachedImage = image
        attachedImageName = name
        isProcessing = false
        return true
    }

    fun finish(ticket: SmartAddImageTicket) {
        if (ticket.epoch == epoch) {
            isProcessing = false
        }
    }

    fun clear() {
        epoch += 1
        isProcessing = false
        attachedImage = null
        attachedImageName = ""
    }
}

internal fun launchWithGuaranteedCleanup(
    scope: CoroutineScope,
    accepted: Boolean,
    onCleanup: () -> Unit,
    block: suspend () -> Unit,
): Job? {
    if (!accepted) {
        onCleanup()
        return null
    }
    val job = scope.launch { block() }
    job.invokeOnCompletion { onCleanup() }
    return job
}

internal fun shouldKeepRestoredSmartAddSheet(
    ownerUid: String?,
    ownerSessionId: String?,
    authStatus: AuthStatus,
    currentUid: String?,
    currentSessionId: String?,
    activeUid: String?,
): Boolean {
    if (ownerUid == null) {
        return true
    }
    return authStatus == AuthStatus.AUTHENTICATED &&
        currentUid == ownerUid &&
        currentSessionId == ownerSessionId &&
        activeUid == ownerUid
}

object SmartAddImageProcessor {
    const val MAX_SOURCE_IMAGE_BYTES = 20 * 1024 * 1024
    const val CLIENT_MAX_IMAGE_BYTES = 1_048_576
    const val MIN_SERVER_IMAGE_BYTES = 65_536
    const val MAX_SOURCE_DIMENSION = 12_000
    const val MAX_SOURCE_PIXELS = 64_000_000L
    const val TARGET_MAX_EDGE = 1536

    private val attemptLadder: List<Pair<Int, List<Int>>> = listOf(
        TARGET_MAX_EDGE to listOf(85, 72, 58),
        1024 to listOf(70),
        768 to listOf(60),
    )

    fun resolveEffectiveMaxBytes(serverMaxBytes: Long?): Int {
        if (serverMaxBytes == null || serverMaxBytes < MIN_SERVER_IMAGE_BYTES) {
            return CLIENT_MAX_IMAGE_BYTES
        }
        return minOf(CLIENT_MAX_IMAGE_BYTES.toLong(), serverMaxBytes).toInt()
    }

    internal fun readBoundedStream(
        stream: InputStream,
        maxBytes: Int = MAX_SOURCE_IMAGE_BYTES,
    ): ByteArray {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(16_384)
        var total = 0
        while (true) {
            val read = stream.read(buffer)
            if (read < 0) break
            total += read
            if (total > maxBytes) {
                throw IllegalArgumentException("原图大小不能超过 20 MB")
            }
            out.write(buffer, 0, read)
        }
        return out.toByteArray()
    }

    fun readBoundedBytes(
        file: File,
        maxBytes: Int = MAX_SOURCE_IMAGE_BYTES,
    ): ByteArray {
        if (!file.exists() || file.length() <= 0L) {
            throw IllegalArgumentException("未获取到拍摄的照片，请重试")
        }
        if (file.length() > maxBytes.toLong()) {
            throw IllegalArgumentException("原图大小不能超过 20 MB")
        }
        return file.inputStream().use { stream ->
            readBoundedStream(stream, maxBytes)
        }
    }

    suspend fun prepareFromUri(
        context: Context,
        uri: Uri,
        maxBytes: Long? = null,
    ): PreparedSmartAddImage = withContext(Dispatchers.IO) {
        val resolver = context.contentResolver
        val bytes = resolver.openInputStream(uri)?.use { stream ->
            readBoundedStream(stream, MAX_SOURCE_IMAGE_BYTES)
        } ?: throw IllegalArgumentException("无法读取所选图片")

        prepareFromBytes(bytes, maxBytes)
    }

    fun prepareFromBytes(
        bytes: ByteArray,
        maxBytes: Long? = null,
    ): PreparedSmartAddImage {
        if (bytes.isEmpty()) {
            throw IllegalArgumentException("所选图片为空，请重新选择")
        }
        if (bytes.size > MAX_SOURCE_IMAGE_BYTES) {
            throw IllegalArgumentException("原图大小不能超过 20 MB")
        }

        val effectiveMax = resolveEffectiveMaxBytes(maxBytes)
        val preferredMax = (effectiveMax * 9L / 10L).toInt()

        val boundsOptions = BitmapFactory.Options().apply {
            inJustDecodeBounds = true
        }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, boundsOptions)
        val rawWidth = boundsOptions.outWidth
        val rawHeight = boundsOptions.outHeight
        if (rawWidth < 1 || rawHeight < 1) {
            throw IllegalArgumentException("无法解码所选图片，请更换为 JPG 或 PNG 图片")
        }
        if (rawWidth > MAX_SOURCE_DIMENSION ||
            rawHeight > MAX_SOURCE_DIMENSION ||
            rawWidth.toLong() * rawHeight.toLong() > MAX_SOURCE_PIXELS
        ) {
            throw IllegalArgumentException("图片分辨率过高，请裁切后再试")
        }

        var sampleSize = 1
        while ((rawWidth / (sampleSize * 2)) >= TARGET_MAX_EDGE || (rawHeight / (sampleSize * 2)) >= TARGET_MAX_EDGE) {
            sampleSize *= 2
        }

        val decodeOptions = BitmapFactory.Options().apply {
            inSampleSize = sampleSize
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOptions)
            ?: throw IllegalArgumentException("无法解码所选图片，请更换后重试")

        val oriented = try {
            applyExifOrientation(decoded, readExifOrientation(bytes))
        } finally {
            // applyExifOrientation returns a new bitmap when transformed; if same instance, keep until flattened
        }

        val baseBitmap = try {
            flattenAndScaleToWhite(oriented, TARGET_MAX_EDGE)
        } finally {
            if (oriented !== decoded) {
                oriented.recycle()
            }
            decoded.recycle()
        }

        var smallestBytes: ByteArray? = null
        var smallestWidth = 0
        var smallestHeight = 0

        try {
            for ((edge, qualities) in attemptLadder) {
                val target = if (edge < max(baseBitmap.width, baseBitmap.height)) {
                    flattenAndScaleToWhite(baseBitmap, edge)
                } else {
                    baseBitmap
                }
                try {
                    for (quality in qualities) {
                        val encoded = compressJpeg(target, quality)
                        if (smallestBytes == null || encoded.size < smallestBytes.size) {
                            smallestBytes = encoded
                            smallestWidth = target.width
                            smallestHeight = target.height
                        }
                        if (encoded.size <= preferredMax) {
                            return finalize(encoded, target.width, target.height)
                        }
                    }
                } finally {
                    if (target !== baseBitmap) {
                        target.recycle()
                    }
                }
            }

            val best = smallestBytes
            if (best != null && best.size <= effectiveMax) {
                return finalize(best, smallestWidth, smallestHeight)
            }
            throw IllegalArgumentException("图片压缩后仍超出上传限制，请裁剪或更换较小的图片")
        } finally {
            baseBitmap.recycle()
        }
    }

    private fun readExifOrientation(bytes: ByteArray): Int =
        runCatching {
            ExifInterface(ByteArrayInputStream(bytes))
                .getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
        }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)

    private fun applyExifOrientation(bitmap: Bitmap, orientation: Int): Bitmap {
        val matrix = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.setScale(-1f, 1f)
            ExifInterface.ORIENTATION_ROTATE_180 -> matrix.setRotate(180f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> {
                matrix.setRotate(180f)
                matrix.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_TRANSPOSE -> {
                matrix.setRotate(90f)
                matrix.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_ROTATE_90 -> matrix.setRotate(90f)
            ExifInterface.ORIENTATION_TRANSVERSE -> {
                matrix.setRotate(-90f)
                matrix.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_ROTATE_270 -> matrix.setRotate(-90f)
            else -> return bitmap
        }
        return Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
    }

    private fun flattenAndScaleToWhite(source: Bitmap, maxEdge: Int): Bitmap {
        val longest = max(source.width, source.height)
        val scale = if (longest > maxEdge) maxEdge.toFloat() / longest.toFloat() else 1f
        val targetWidth = max(1, (source.width * scale).roundToInt())
        val targetHeight = max(1, (source.height * scale).roundToInt())
        val output = Bitmap.createBitmap(targetWidth, targetHeight, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(output)
        canvas.drawColor(Color.WHITE)
        val matrix = Matrix().apply {
            setScale(targetWidth.toFloat() / source.width.toFloat(), targetHeight.toFloat() / source.height.toFloat())
        }
        canvas.drawBitmap(source, matrix, Paint(Paint.FILTER_BITMAP_FLAG))
        return output
    }

    private fun compressJpeg(bitmap: Bitmap, quality: Int): ByteArray {
        val baos = ByteArrayOutputStream()
        if (!bitmap.compress(Bitmap.CompressFormat.JPEG, quality, baos)) {
            throw IllegalStateException("图片编码失败，请重试")
        }
        return baos.toByteArray()
    }

    private fun finalize(jpegBytes: ByteArray, width: Int, height: Int): PreparedSmartAddImage {
        val encoded = Base64.encodeToString(jpegBytes, Base64.NO_WRAP)
        return PreparedSmartAddImage(
            dataUrl = "data:image/jpeg;base64,$encoded",
            previewBytes = jpegBytes,
            width = width,
            height = height,
            sizeBytes = jpegBytes.size,
        )
    }
}
