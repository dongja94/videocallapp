package com.example.videocall

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.darkColorScheme
import androidx.compose.ui.Modifier
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.example.videocall.call.CallState
import com.example.videocall.push.IncomingCall
import com.example.videocall.push.Notifier
import com.example.videocall.ui.AppRoot
import com.example.videocall.ui.FriendQr
import com.example.videocall.update.StoreUpdateDialog
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val app get() = application as VideoCallApp

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) handleIntent(intent)
        // 전화가 오거나 통화 중일 때만 잠금 화면 위에 표시 (평소에는 잠금을 풀어야 앱이 보임)
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.CREATED) {
                app.callManager.state.collect { s ->
                    setShowWhenLocked(s != CallState.Idle)
                    setTurnScreenOn(s is CallState.Ringing)
                }
            }
        }
        setContent {
            MaterialTheme(colorScheme = darkColorScheme()) {
                Surface(Modifier.fillMaxSize()) {
                    AppRoot(app)
                    StoreUpdateDialog()
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    private fun handleIntent(intent: Intent?) {
        // Begent 계정 로그인 화면(Custom Tab)에서 돌아옴: videocall://oauth/callback?code&state
        val data = intent?.data
        if (intent?.action == Intent.ACTION_VIEW && data?.scheme == "videocall" && data.host == "oauth") {
            app.auth.onSsoCallback(data)
            return
        }
        val action = when (intent?.action) {
            Notifier.ACTION_OPEN_ROOM ->
                intent.getLongExtra(Notifier.EXTRA_ROOM_ID, -1).takeIf { it >= 0 }?.let { NotificationAction.OpenRoom(it) }
            Notifier.ACTION_SHOW_INCOMING -> IncomingCall.from(intent)?.let { NotificationAction.ShowIncoming(it) }
            Notifier.ACTION_ACCEPT_CALL -> IncomingCall.from(intent)?.let { NotificationAction.AcceptCall(it) }
            Intent.ACTION_VIEW -> FriendQr.parse(intent.dataString)?.let { NotificationAction.AddFriend(it) }
                ?: meetingCode(intent.dataString)?.let { NotificationAction.JoinMeeting(it) }
            else -> null
        } ?: return
        // 앱 프로세스가 새로 시작된 경우를 위해 수신 상태를 먼저 복원한다
        when (action) {
            is NotificationAction.ShowIncoming -> app.callManager.onIncoming(action.call)
            else -> Unit
        }
        app.pendingAction.value = action
    }
}

/** videocall://meet/<코드> 또는 https://<서버>/m/<코드> 에서 회의 코드를 꺼낸다 */
fun meetingCode(link: String?): String? {
    if (link.isNullOrBlank()) return null
    val uri = runCatching { android.net.Uri.parse(link) }.getOrNull() ?: return null
    val isMeet = (uri.scheme == "videocall" && uri.host == "meet") || uri.path?.startsWith("/m/") == true
    if (!isMeet) return null
    return Regex("[a-z]{3}-[a-z]{4}-[a-z]{3}").find(link.lowercase())?.value
}
