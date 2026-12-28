package com.example.videocall

import android.app.Application
import android.content.Context
import com.example.videocall.auth.AuthRepository
import com.example.videocall.auth.Session
import com.example.videocall.call.CallManager
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.ProcessLifecycleOwner
import com.example.videocall.chat.ChatRepository
import com.example.videocall.net.ApiClient
import com.example.videocall.push.IncomingCall
import com.example.videocall.push.Notifier
import com.example.videocall.push.PushRegistrar
import com.example.videocall.signaling.SignalingClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch

/** 로그인 세션, 서버 연결, 대화/통화 상태는 화면 재생성과 무관하게 앱 프로세스 단위로 유지한다. */
class VideoCallApp : Application() {
    val prefs by lazy { Prefs(this) }
    val signaling by lazy { SignalingClient(BuildConfig.WS_URL) }
    val auth by lazy { AuthRepository(BuildConfig.SERVER_URL, prefs, signaling, this) }
    val api by lazy { ApiClient(BuildConfig.SERVER_URL) { auth.session.value?.token } }
    val chat by lazy { ChatRepository(api, signaling) }
    val notifier by lazy { Notifier(this) }
    val callManager by lazy { CallManager(this, signaling, foreground, notifier) }
    val pushRegistrar by lazy { PushRegistrar(this, api, auth, signaling) }

    /** 앱 화면이 보이는지 (푸시로 깨어난 경우 false) */
    private val _foreground = MutableStateFlow(false)
    val foreground: StateFlow<Boolean> = _foreground.asStateFlow()

    /** 알림을 눌러 앱이 열렸을 때 처리할 동작 (AppRoot 가 처리 후 비움) */
    val pendingAction = MutableStateFlow<NotificationAction?>(null)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    override fun onCreate() {
        super.onCreate()
        ProcessLifecycleOwner.get().lifecycle.addObserver(LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> _foreground.value = true
                Lifecycle.Event.ON_STOP -> _foreground.value = false
                else -> Unit
            }
        })
        scope.launch { foreground.collect { signaling.setForeground(it) } }
        // 메시지/통화 수신을 놓치지 않도록 앱 시작 시 바로 구독을 시작한다
        notifier
        chat
        callManager
        auth
        pushRegistrar
        // 로그아웃하면 남은 알림을 지운다
        scope.launch { auth.session.drop(1).collect { if (it == null) notifier.cancelAll() } }
    }
}

/** 알림에서 앱으로 넘어온 동작 */
sealed interface NotificationAction {
    data class OpenRoom(val roomId: Long) : NotificationAction
    data class ShowIncoming(val call: IncomingCall) : NotificationAction
    data class AcceptCall(val call: IncomingCall) : NotificationAction
    /** 친구 추가 QR 링크로 열림 */
    data class AddFriend(val userId: String) : NotificationAction
    /** 회의 링크로 열림 */
    data class JoinMeeting(val code: String) : NotificationAction
}

class Prefs(context: Context) {
    private val sp = context.getSharedPreferences("settings", Context.MODE_PRIVATE)

    var session: Session?
        get() {
            val token = sp.getString("token", null) ?: return null
            val id = sp.getString("userId", null) ?: return null
            return Session(token, id, sp.getString("userName", null) ?: id)
        }
        set(value) {
            sp.edit().apply {
                if (value == null) {
                    remove("token"); remove("userId"); remove("userName")
                } else {
                    putString("token", value.token)
                    putString("userId", value.userId)
                    putString("userName", value.name)
                }
            }.apply()
        }

    /** 마지막으로 로그인한 아이디 (로그인 화면 자동 입력용) */
    var lastUserId: String
        get() = sp.getString("lastUserId", null) ?: ""
        set(value) = sp.edit().putString("lastUserId", value).apply()
}
