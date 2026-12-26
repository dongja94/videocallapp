package com.example.videocall.ui

import android.graphics.Bitmap
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.QrCodeScanner
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.videocall.auth.Session
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions

/**
 * 친구 추가 QR 의 내용: `videocall://add-friend?id=<아이디>`
 * 앱의 스캐너로 찍거나, 기본 카메라 앱으로 찍어 링크를 열면 그 사용자를 친구로 추가한다.
 */
object FriendQr {
    private const val SCHEME = "videocall"
    private const val HOST = "add-friend"
    private val USER_ID_RE = Regex("^[a-z0-9_]{4,20}$")

    fun link(userId: String): String = "$SCHEME://$HOST?id=${Uri.encode(userId)}"

    /** QR/링크 내용에서 아이디를 꺼낸다. 친구 추가 QR 이 아니면 null */
    fun parse(text: String?): String? {
        if (text.isNullOrBlank()) return null
        val uri = runCatching { Uri.parse(text.trim()) }.getOrNull() ?: return null
        if (!uri.scheme.equals(SCHEME, ignoreCase = true) || !uri.host.equals(HOST, ignoreCase = true)) return null
        val id = runCatching { uri.getQueryParameter("id") }.getOrNull()?.trim()?.lowercase() ?: return null
        return id.takeIf { USER_ID_RE.matches(it) }
    }

    /** 흰 바탕에 검은 점의 QR 비트맵 (모듈 하나가 [scale] 픽셀) */
    fun bitmap(text: String, scale: Int = 12): Bitmap {
        val hints = mapOf(EncodeHintType.MARGIN to 1, EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.M)
        val m = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0, hints)
        val w = m.width * scale
        val h = m.height * scale
        val pixels = IntArray(w * h)
        for (y in 0 until h) {
            for (x in 0 until w) {
                pixels[y * w + x] = if (m.get(x / scale, y / scale)) 0xFF000000.toInt() else 0xFFFFFFFF.toInt()
            }
        }
        return Bitmap.createBitmap(pixels, w, h, Bitmap.Config.ARGB_8888)
    }
}

/**
 * QR 스캐너를 여는 함수를 돌려준다. 친구 추가 QR 을 찍으면 [onUserId], 다른 QR 이면 [onInvalid].
 * 카메라 권한은 스캐너 화면이 직접 요청한다.
 */
@Composable
fun rememberFriendQrScanner(onUserId: (String) -> Unit, onInvalid: () -> Unit): () -> Unit {
    val launcher = rememberLauncherForActivityResult(ScanContract()) { result ->
        val text = result.contents ?: return@rememberLauncherForActivityResult // 취소
        FriendQr.parse(text)?.let(onUserId) ?: onInvalid()
    }
    return {
        launcher.launch(
            ScanOptions()
                .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                .setPrompt("친구의 QR 코드를 화면 가운데에 비추세요")
                .setBeepEnabled(false)
                .setOrientationLocked(false)
        )
    }
}

/** 내 QR 코드: 친구가 찍으면 그 친구의 목록에 내가 추가된다. 여기서 다른 사람의 QR 을 스캔할 수도 있다. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MyQrScreen(session: Session, onBack: () -> Unit, onScan: () -> Unit) {
    val qr = remember(session.userId) { FriendQr.bitmap(FriendQr.link(session.userId)).asImageBitmap() }
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("내 QR 코드") },
                navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "뒤로") } },
            )
        },
    ) { padding ->
        Column(
            Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Avatar(session.name, 64.dp)
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text(session.name, fontSize = 22.sp, fontWeight = FontWeight.SemiBold)
                Text("@${session.userId}", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Spacer(Modifier.height(4.dp))
            Box(
                Modifier
                    .background(androidx.compose.ui.graphics.Color.White, RoundedCornerShape(16.dp))
                    .padding(16.dp),
            ) {
                Image(
                    bitmap = qr,
                    contentDescription = "내 친구 추가 QR 코드",
                    modifier = Modifier.size(240.dp),
                    filterQuality = FilterQuality.None,
                )
            }
            Text(
                "친구가 앱에서 이 QR 코드를 스캔하면\n친구 목록에 내가 추가됩니다",
                textAlign = TextAlign.Center,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(8.dp))
            Button(onClick = onScan, modifier = Modifier.fillMaxWidth()) {
                Icon(Icons.Default.QrCodeScanner, null)
                Spacer(Modifier.width(8.dp))
                Text("친구 QR 코드 스캔")
            }
        }
    }
}
