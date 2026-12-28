package com.ensocode.app.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File

/**
 * Silent native Android clipboard read/write supporting both text and PNG image payloads.
 */
class NativeClipboardHelper(private val context: Context) {
    private val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager

    fun read(): JSONObject? {
        val clip = try {
            clipboard.primaryClip
        } catch (_: Throwable) {
            null
        } ?: return null
        if (clip.itemCount == 0) return null

        val result = JSONObject()
        val item = clip.getItemAt(0)
        val mimeDesc = clip.description

        // Check image URI first
        val uri = item.uri
        if (uri != null) {
            val mime = context.contentResolver.getType(uri)
                ?: (0 until (mimeDesc?.mimeTypeCount ?: 0))
                    .map { mimeDesc.getMimeType(it) }
                    .firstOrNull { it.startsWith("image/") }
            if (mime != null && mime.startsWith("image/")) {
                val pngBase64 = readImageUriAsPngBase64(uri)
                if (pngBase64 != null) {
                    result.put("imagePngBase64", pngBase64)
                }
            }
        }

        val text = item.coerceToText(context)?.toString()
        if (!text.isNullOrEmpty() && !result.has("imagePngBase64")) {
            result.put("text", text)
        } else if (!text.isNullOrEmpty() && item.text != null) {
            result.put("text", item.text.toString())
        }

        return if (result.length() == 0) null else result
    }

    fun write(text: String?, imagePngBase64: String?): Boolean {
        return try {
            if (!imagePngBase64.isNullOrEmpty()) {
                val bytes = Base64.decode(imagePngBase64, Base64.DEFAULT)
                val dir = File(context.cacheDir, "clipboard").apply { mkdirs() }
                val outFile = File(dir, "clip.png")
                outFile.writeBytes(bytes)
                val uri = FileProvider.getUriForFile(
                    context,
                    "${context.packageName}.fileprovider",
                    outFile,
                )
                val clip = ClipData.newUri(context.contentResolver, "EnsoCode Image", uri)
                if (!text.isNullOrEmpty()) {
                    clip.addItem(ClipData.Item(text))
                }
                clipboard.setPrimaryClip(clip)
                true
            } else if (text != null) {
                clipboard.setPrimaryClip(ClipData.newPlainText("EnsoCode", text))
                true
            } else {
                false
            }
        } catch (_: Throwable) {
            false
        }
    }

    private fun readImageUriAsPngBase64(uri: android.net.Uri): String? {
        return try {
            context.contentResolver.openInputStream(uri)?.use { stream ->
                val rawBytes = stream.readBytes()
                if (rawBytes.isEmpty() || rawBytes.size > MAX_IMAGE_BYTES) return null
                // If already PNG, encode directly; otherwise transcode to PNG
                val isPng = rawBytes.size >= 8 &&
                    rawBytes[0] == 0x89.toByte() &&
                    rawBytes[1] == 0x50.toByte() &&
                    rawBytes[2] == 0x4E.toByte() &&
                    rawBytes[3] == 0x47.toByte()
                val pngBytes = if (isPng) {
                    rawBytes
                } else {
                    val bmp = BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size) ?: return null
                    val out = ByteArrayOutputStream()
                    bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
                    bmp.recycle()
                    out.toByteArray()
                }
                Base64.encodeToString(pngBytes, Base64.NO_WRAP)
            }
        } catch (_: Throwable) {
            null
        }
    }

    companion object {
        private const val MAX_IMAGE_BYTES = 16 * 1024 * 1024
    }
}
