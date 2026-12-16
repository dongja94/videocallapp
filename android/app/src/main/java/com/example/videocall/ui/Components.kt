package com.example.videocall.ui

import android.Manifest
import android.content.pm.PackageManager
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Groups
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import org.webrtc.EglBase
import org.webrtc.RendererCommon
import org.webrtc.SurfaceViewRenderer
import org.webrtc.VideoTrack
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

val Green = Color(0xFF2E9D4F)
val Red = Color(0xFFD93838)

private val avatarColors = listOf(
    Color(0xFF3B6EF5), Color(0xFF2E9D4F), Color(0xFFD9822B), Color(0xFF9B51E0), Color(0xFFD93838), Color(0xFF16A2B8)
)

@Composable
fun Avatar(name: String, size: Dp, modifier: Modifier = Modifier, online: Boolean? = null, group: Boolean = false) {
    val color = avatarColors[Math.floorMod(name.hashCode(), avatarColors.size)]
    Box(modifier.size(size)) {
        Box(Modifier.size(size).background(color, CircleShape), contentAlignment = Alignment.Center) {
            if (group) {
                Icon(Icons.Default.Groups, null, Modifier.size(size * 0.55f), tint = Color.White)
            } else {
                Text(
                    text = name.take(1).uppercase(),
                    color = Color.White,
                    fontWeight = FontWeight.Bold,
                    fontSize = (size.value * 0.4f).sp,
                )
            }
        }
        if (online != null) {
            Box(
                Modifier
                    .align(Alignment.BottomEnd)
                    .size(size * 0.3f)
                    .background(if (online) Green else Color.Gray, CircleShape)
                    .border(2.dp, MaterialTheme.colorScheme.surface, CircleShape)
            )
        }
    }
}

@Composable
fun UnreadBadge(count: Int) {
    if (count <= 0) return
    Box(
        Modifier.background(Red, RoundedCornerShape(10.dp)).padding(horizontal = 7.dp, vertical = 1.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(if (count > 99) "99+" else count.toString(), color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.Bold)
    }
}

/** 연결 상태 안내 띠 */
@Composable
fun StatusBanner(text: String, onRetry: (() -> Unit)?, actionLabel: String = "재연결") {
    Row(
        Modifier
            .fillMaxWidth()
            .background(MaterialTheme.colorScheme.errorContainer)
            .padding(horizontal = 16.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text, Modifier.weight(1f), color = MaterialTheme.colorScheme.onErrorContainer, fontSize = 13.sp)
        if (onRetry != null) TextButton(onClick = onRetry) { Text(actionLabel) }
    }
}

/** WebRTC 영상 트랙을 SurfaceViewRenderer 로 그린다. */
@Composable
fun VideoRenderer(
    track: VideoTrack?,
    eglContext: EglBase.Context,
    mirror: Boolean,
    modifier: Modifier = Modifier,
    overlay: Boolean = false,
) {
    val context = LocalContext.current
    val renderer = remember {
        SurfaceViewRenderer(context).apply {
            init(eglContext, null)
            setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FILL)
            setEnableHardwareScaler(true)
            if (overlay) setZOrderMediaOverlay(true)
        }
    }
    // 순서 주의: onDispose 는 역순으로 실행되므로 sink 제거 후 release 된다
    DisposableEffect(renderer) {
        onDispose { renderer.release() }
    }
    DisposableEffect(track) {
        // 트랙이 다른 스레드에서 이미 해제됐을 수 있으므로 예외는 무시
        track?.let { runCatching { it.addSink(renderer) } }
        onDispose {
            track?.let { runCatching { it.removeSink(renderer) } }
            renderer.clearImage()
        }
    }
    AndroidView(
        factory = { renderer },
        update = { it.setMirror(mirror) },
        modifier = modifier,
    )
}

/** 통화 중 화면 꺼짐 방지 */
@Composable
fun KeepScreenOn(enabled: Boolean) {
    val view = LocalView.current
    DisposableEffect(enabled) {
        view.keepScreenOn = enabled
        onDispose { view.keepScreenOn = false }
    }
}

fun callPermissions(video: Boolean): Array<String> =
    if (video) arrayOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.CAMERA)
    else arrayOf(Manifest.permission.RECORD_AUDIO)

/**
 * 권한이 있으면 바로 실행하고, 없으면 요청한 뒤 허용 시 실행한다.
 * 반환 함수: (권한 목록, 허용 시 동작, 거부 시 동작)
 */
@Composable
fun rememberPermissionGate(): (Array<String>, () -> Unit, () -> Unit) -> Unit {
    val context = LocalContext.current
    var onGranted by remember { mutableStateOf<(() -> Unit)?>(null) }
    var onDenied by remember { mutableStateOf<(() -> Unit)?>(null) }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        if (result.values.all { it }) {
            onGranted?.invoke()
        } else {
            Toast.makeText(context, "통화하려면 마이크/카메라 권한이 필요합니다", Toast.LENGTH_LONG).show()
            onDenied?.invoke()
        }
        onGranted = null
        onDenied = null
    }
    return { permissions, granted, denied ->
        val missing = permissions.filter {
            ContextCompat.checkSelfPermission(context, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) {
            granted()
        } else {
            onGranted = granted
            onDenied = denied
            launcher.launch(missing.toTypedArray())
        }
    }
}

/** 대화 목록용 시각: 오늘이면 "오후 3:12", 아니면 "12월 11일" */
fun formatListTime(millis: Long): String {
    val now = Calendar.getInstance()
    val t = Calendar.getInstance().apply { timeInMillis = millis }
    val sameDay = now.get(Calendar.YEAR) == t.get(Calendar.YEAR) && now.get(Calendar.DAY_OF_YEAR) == t.get(Calendar.DAY_OF_YEAR)
    val pattern = if (sameDay) "a h:mm" else "M월 d일"
    return SimpleDateFormat(pattern, Locale.KOREA).format(Date(millis))
}

/** 메시지 시각: "오후 3:12" */
fun formatMessageTime(millis: Long): String = SimpleDateFormat("a h:mm", Locale.KOREA).format(Date(millis))

fun formatDuration(ms: Long): String {
    val total = (ms / 1000).coerceAtLeast(0)
    val h = total / 3600
    val m = (total % 3600) / 60
    val s = total % 60
    return if (h > 0) "%d:%02d:%02d".format(h, m, s) else "%02d:%02d".format(m, s)
}
