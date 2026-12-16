package com.example.videocall.ui

import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.CallEnd
import androidx.compose.material.icons.filled.Cameraswitch
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material.icons.filled.VideocamOff
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.example.videocall.call.CallManager
import com.example.videocall.call.CallState
import kotlinx.coroutines.delay
import org.webrtc.EglBase
import org.webrtc.VideoTrack
import kotlin.math.ceil

private val CallBackground = Color(0xFF15181E)

@Composable
fun IncomingCallScreen(state: CallState.Ringing, onAccept: () -> Unit, onDecline: () -> Unit) {
    BackHandler { onDecline() }
    Column(
        Modifier.fillMaxSize().background(CallBackground).safeDrawingPadding().padding(32.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Spacer(Modifier.weight(1f))
        Avatar(if (state.isGroup) state.roomName else state.fromName, 120.dp, group = state.isGroup)
        Spacer(Modifier.height(24.dp))
        Text(
            if (state.isGroup) state.roomName else state.fromName,
            fontSize = 30.sp, fontWeight = FontWeight.Bold, color = Color.White,
            maxLines = 1, overflow = TextOverflow.Ellipsis,
        )
        Spacer(Modifier.height(8.dp))
        val kind = if (state.video) "영상통화" else "음성통화"
        Text(if (state.isGroup) "${state.fromName}님의 그룹 $kind" else "$kind 수신 중...", color = Color.LightGray)
        Spacer(Modifier.weight(2f))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
            RoundButton(Icons.Default.CallEnd, "거절", Red, onDecline)
            RoundButton(if (state.video) Icons.Default.Videocam else Icons.Default.Call, "받기", Green, onAccept)
        }
        Spacer(Modifier.height(32.dp))
    }
}

/** 화면에 그릴 참가자 칸 (나 포함) */
private data class Tile(
    val id: String,
    val name: String,
    val track: VideoTrack?,
    val isMe: Boolean,
    val status: String?,
)

@Composable
fun CallScreen(calls: CallManager, state: CallState.InCall) {
    val media by calls.media.collectAsStateWithLifecycle()
    val local by calls.localVideo.collectAsStateWithLifecycle()

    var now by remember { mutableLongStateOf(SystemClock.elapsedRealtime()) }
    LaunchedEffect(state.connectedAt) {
        while (state.connectedAt != null) {
            now = SystemClock.elapsedRealtime()
            delay(1000)
        }
    }
    val status = when {
        state.participants.isEmpty() -> if (state.isGroup) "참가자를 기다리는 중..." else "호출 중..."
        state.connectedAt == null -> "연결 중..."
        else -> formatDuration(now - state.connectedAt) + if (state.participants.size > 1) " · ${state.participants.size + 1}명" else ""
    }

    BackHandler { /* 실수로 통화가 끊기지 않도록 뒤로가기 무시 */ }

    val tiles = buildList {
        add(Tile("me", "나", if (media.cameraOn) local else null, isMe = true, status = if (!media.micOn) "음소거" else null))
        state.participants.forEach { add(Tile(it.id, it.name, it.videoTrack, isMe = false, status = if (it.connected) null else "연결 중...")) }
    }

    Column(Modifier.fillMaxSize().background(CallBackground).safeDrawingPadding()) {
        Column(Modifier.padding(horizontal = 20.dp, vertical = 12.dp)) {
            Text(state.roomName, fontSize = 22.sp, fontWeight = FontWeight.Bold, color = Color.White, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(status, color = Color.LightGray)
        }

        TileGrid(
            tiles = tiles,
            video = state.video,
            eglContext = calls.eglBase.eglBaseContext,
            mirrorMe = media.frontCamera,
            modifier = Modifier.weight(1f).fillMaxWidth().padding(horizontal = 8.dp),
        )

        Row(
            Modifier.fillMaxWidth().padding(vertical = 20.dp),
            horizontalArrangement = Arrangement.SpaceEvenly,
        ) {
            // 강조(흰색) = 사용자가 바꾼 상태: 마이크 꺼짐, 카메라 꺼짐, 스피커 켜짐
            ToggleButton(if (media.micOn) Icons.Default.Mic else Icons.Default.MicOff, "마이크", highlighted = !media.micOn) { calls.toggleMic() }
            if (state.video) {
                ToggleButton(if (media.cameraOn) Icons.Default.Videocam else Icons.Default.VideocamOff, "카메라", highlighted = !media.cameraOn) { calls.toggleCamera() }
                ToggleButton(Icons.Default.Cameraswitch, "전환", highlighted = false) { calls.switchCamera() }
            }
            ToggleButton(Icons.AutoMirrored.Filled.VolumeUp, "스피커", highlighted = media.speakerOn) { calls.toggleSpeaker() }
            RoundButton(Icons.Default.CallEnd, "나가기", Red) { calls.hangup() }
        }
    }
}

@Composable
private fun TileGrid(tiles: List<Tile>, video: Boolean, eglContext: EglBase.Context, mirrorMe: Boolean, modifier: Modifier) {
    BoxWithConstraints(modifier) {
        val landscape = maxWidth > maxHeight
        val n = tiles.size
        val cols = when {
            n <= 1 -> 1
            n == 2 -> if (landscape) 2 else 1
            n <= 4 -> 2
            else -> if (landscape) 3 else 2
        }
        val rows = ceil(n / cols.toFloat()).toInt()
        Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            for (r in 0 until rows) {
                Row(Modifier.weight(1f).fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (c in 0 until cols) {
                        val tile = tiles.getOrNull(r * cols + c)
                        Box(Modifier.weight(1f).fillMaxSize()) {
                            if (tile != null) key(tile.id) { TileView(tile, video, eglContext, mirrorMe) }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TileView(tile: Tile, video: Boolean, eglContext: EglBase.Context, mirrorMe: Boolean) {
    Box(
        Modifier.fillMaxSize().clip(RoundedCornerShape(10.dp)).background(Color(0xFF22262E)),
        contentAlignment = Alignment.Center,
    ) {
        if (video && tile.track != null) {
            VideoRenderer(tile.track, eglContext, mirror = tile.isMe && mirrorMe, modifier = Modifier.fillMaxSize())
        } else {
            Avatar(tile.name, 72.dp)
        }
        Text(
            tile.name + (tile.status?.let { " · $it" } ?: ""),
            color = Color.White,
            fontSize = 13.sp,
            modifier = Modifier
                .align(Alignment.BottomStart)
                .padding(8.dp)
                .background(Color.Black.copy(alpha = 0.5f), RoundedCornerShape(6.dp))
                .padding(horizontal = 8.dp, vertical = 2.dp),
        )
    }
}

@Composable
private fun RoundButton(icon: ImageVector, label: String, color: Color, onClick: () -> Unit) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        FilledIconButton(
            onClick = onClick,
            modifier = Modifier.size(64.dp),
            shape = CircleShape,
            colors = IconButtonDefaults.filledIconButtonColors(containerColor = color, contentColor = Color.White),
        ) { Icon(icon, label, Modifier.size(30.dp)) }
        Spacer(Modifier.height(6.dp))
        Text(label, color = Color.White, fontSize = 13.sp)
    }
}

@Composable
private fun ToggleButton(icon: ImageVector, label: String, highlighted: Boolean, onClick: () -> Unit) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        FilledIconButton(
            onClick = onClick,
            modifier = Modifier.size(54.dp),
            shape = CircleShape,
            colors = IconButtonDefaults.filledIconButtonColors(
                containerColor = if (highlighted) Color.White else Color.White.copy(alpha = 0.2f),
                contentColor = if (highlighted) Color.Black else Color.White,
            ),
        ) { Icon(icon, label) }
        Spacer(Modifier.height(6.dp))
        Text(label, color = Color.White, fontSize = 12.sp)
    }
}
