package com.example.videocall.signaling

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import com.example.videocall.model.User
import org.webrtc.PeerConnection
import java.util.concurrent.TimeUnit

sealed interface ConnectionState {
    data object Disconnected : ConnectionState
    data object Connecting : ConnectionState
    data class Connected(val user: User) : ConnectionState
    /** 일시적인 실패. 자동으로 재연결한다. */
    data class Reconnecting(val reason: String) : ConnectionState
    /** 토큰이 만료/무효. 다시 로그인해야 한다. */
    data object AuthFailed : ConnectionState
    /** 같은 계정으로 다른 기기에서 로그인함 */
    data object Replaced : ConnectionState
}

/**
 * 시그널링 서버(WebSocket)와의 연결. 서버 프로토콜은 server/index.js 주석 참고.
 * 받은 메시지는 [messages] 로 흘려보내고(대화는 ChatRepository, 통화는 CallManager 가 처리), ICE 서버 설정은 직접 보관한다.
 */
class SignalingClient(private val wsUrl: String) {
    private val http = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .pingInterval(20, TimeUnit.SECONDS)
        .build()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Volatile private var socket: WebSocket? = null
    @Volatile private var token: String? = null
    private var reconnectJob: Job? = null
    private var retryDelayMs = INITIAL_RETRY_MS

    private val _state = MutableStateFlow<ConnectionState>(ConnectionState.Disconnected)
    val state: StateFlow<ConnectionState> = _state.asStateFlow()

    private val _messages = MutableSharedFlow<JSONObject>(extraBufferCapacity = 256)
    val messages: SharedFlow<JSONObject> = _messages.asSharedFlow()

    /** 앱이 화면에 보이는지. false 면 서버가 메시지/전화를 푸시로도 보낸다 */
    @Volatile private var foreground = false

    fun setForeground(value: Boolean) {
        foreground = value
        if (_state.value is ConnectionState.Connected) {
            send(JSONObject().put("type", "app-state").put("foreground", value))
        }
    }

    @Volatile
    var iceServers: List<PeerConnection.IceServer> = DEFAULT_ICE
        private set

    @Synchronized
    fun connect(token: String) {
        this.token = token
        retryDelayMs = INITIAL_RETRY_MS
        open(ConnectionState.Connecting)
    }

    @Synchronized
    fun disconnect() {
        token = null
        reconnectJob?.cancel()
        socket?.close(1000, "logout")
        socket = null
        _state.value = ConnectionState.Disconnected
    }

    /** 메시지 전송. 연결되어 있지 않으면 false. */
    fun send(message: JSONObject): Boolean = socket?.send(message.toString()) ?: false

    /** 접속 후 바뀐 내 표시 이름 (서버의 profile 이벤트) */
    @Volatile private var myName: String? = null

    /** 현재 로그인한 사용자 (연결 중일 때) */
    val me: User?
        get() = (_state.value as? ConnectionState.Connected)?.user?.let { u -> myName?.let { u.copy(name = it) } ?: u }

    @Synchronized
    private fun open(state: ConnectionState) {
        val t = token ?: return
        reconnectJob?.cancel()
        socket?.cancel()
        _state.value = state
        socket = http.newWebSocket(Request.Builder().url(wsUrl).build(), Listener(t))
    }

    @Synchronized
    private fun scheduleReconnect(reason: String) {
        socket = null
        if (token == null) {
            _state.value = ConnectionState.Disconnected
            return
        }
        _state.value = ConnectionState.Reconnecting(reason)
        val wait = retryDelayMs
        retryDelayMs = (retryDelayMs * 2).coerceAtMost(MAX_RETRY_MS)
        reconnectJob?.cancel()
        reconnectJob = scope.launch {
            delay(wait)
            open(ConnectionState.Reconnecting(reason))
        }
    }

    @Synchronized
    private fun stop(state: ConnectionState) {
        token = null
        reconnectJob?.cancel()
        socket = null
        _state.value = state
    }

    private inner class Listener(private val token: String) : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            if (webSocket !== socket) return
            webSocket.send(JSONObject().put("type", "auth").put("token", token).put("foreground", foreground).put("platform", "android").toString())
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            if (webSocket !== socket) return
            val msg = runCatching { JSONObject(text) }.getOrNull() ?: return
            when (msg.optString("type")) {
                "registered" -> {
                    iceServers = parseIceServers(msg.optJSONArray("iceServers"))
                    retryDelayMs = INITIAL_RETRY_MS
                    myName = null
                    _state.value = ConnectionState.Connected(User(msg.getString("id"), msg.getString("name")))
                    // 인증 메시지를 보낸 뒤 화면 상태가 바뀌었을 수 있으므로 한 번 더 알린다
                    webSocket.send(JSONObject().put("type", "app-state").put("foreground", foreground).toString())
                }
                "profile" -> msg.optJSONObject("user")?.let { u ->
                    if (u.optString("id") == me?.id) myName = u.optString("name")
                }
                "error" -> when (msg.optString("code")) {
                    "auth_failed" -> return stop(ConnectionState.AuthFailed)
                    "replaced" -> return stop(ConnectionState.Replaced)
                }
            }
            _messages.tryEmit(msg)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            if (webSocket !== socket) return
            scheduleReconnect("서버와 연결이 끊어졌습니다")
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            if (webSocket !== socket) return
            scheduleReconnect("서버에 연결할 수 없습니다")
        }
    }

    private fun parseIceServers(arr: JSONArray?): List<PeerConnection.IceServer> {
        if (arr == null || arr.length() == 0) return DEFAULT_ICE
        return (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            val urls = when (val u = o.opt("urls")) {
                is JSONArray -> (0 until u.length()).map { u.getString(it) }
                is String -> listOf(u)
                else -> return@mapNotNull null
            }
            PeerConnection.IceServer.builder(urls)
                .setUsername(o.optString("username", ""))
                .setPassword(o.optString("credential", ""))
                .createIceServer()
        }
    }

    companion object {
        private const val INITIAL_RETRY_MS = 2_000L
        private const val MAX_RETRY_MS = 30_000L
        private val DEFAULT_ICE = listOf(
            PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer()
        )
    }
}
