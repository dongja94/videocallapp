package com.example.videocall.call

import android.content.Context
import android.os.SystemClock
import android.util.Log
import com.example.videocall.push.IncomingCall
import com.example.videocall.push.Notifier
import com.example.videocall.signaling.ConnectionState
import com.example.videocall.signaling.SignalingClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.Camera1Enumerator
import org.webrtc.Camera2Enumerator
import org.webrtc.CameraVideoCapturer
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import org.webrtc.audio.JavaAudioDeviceModule
import java.util.concurrent.Executors
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** 통화 상대 (나 제외) */
data class Participant(
    val id: String,
    val name: String,
    val videoTrack: VideoTrack? = null,
    val connected: Boolean = false,
)

sealed interface CallState {
    data object Idle : CallState

    /** 전화가 오는 중 */
    data class Ringing(
        val roomId: Long,
        val roomName: String,
        val fromName: String,
        val isGroup: Boolean,
        val video: Boolean,
        /** 서버 기준 통화 시작 시각 (같은 통화인지 구분) */
        val startedAt: Long = 0,
    ) : CallState {
        fun toIncoming() = IncomingCall(roomId, roomName, fromName, isGroup, video, startedAt)
    }

    /** 통화 중 (내가 시작해서 상대를 기다리는 중 포함) */
    data class InCall(
        val roomId: Long,
        val roomName: String,
        val isGroup: Boolean,
        val video: Boolean,
        val participants: List<Participant> = emptyList(),
        /** SystemClock.elapsedRealtime() 기준, 처음 누군가와 연결된 시각 */
        val connectedAt: Long? = null,
    ) : CallState
}

data class MediaState(
    val micOn: Boolean = true,
    val cameraOn: Boolean = true,
    val speakerOn: Boolean = false,
    val frontCamera: Boolean = true,
)

/**
 * 대화방 단위 다자간 통화 (메시 방식: 참가자마다 PeerConnection 하나).
 * 새로 들어온 쪽이 기존 참가자 각각에게 offer 를 보낸다.
 * 모든 WebRTC 조작은 단일 스레드(rtc)에서 순서대로 실행한다.
 *
 * 전화 수신은 WebSocket(call-ring), 푸시(FCM), 알림 Intent 어느 쪽으로 와도 [onIncoming] 하나로 모인다.
 * 앱이 화면에 보이면 앱 안에서 벨소리를 울리고, 아니면 전체 화면 전화 알림을 띄운다.
 */
class CallManager(
    context: Context,
    private val signaling: SignalingClient,
    private val foreground: StateFlow<Boolean>,
    private val notifier: Notifier,
) {
    private val appContext = context.applicationContext
    private val rtcDispatcher = Executors.newSingleThreadExecutor { r -> Thread(r, "rtc") }.asCoroutineDispatcher()
    private val scope = CoroutineScope(SupervisorJob() + rtcDispatcher)
    private val audio = CallAudio(appContext)

    val eglBase: EglBase = EglBase.create()
    private val factory: PeerConnectionFactory by lazy { createFactory() }

    private val _state = MutableStateFlow<CallState>(CallState.Idle)
    val state: StateFlow<CallState> = _state.asStateFlow()

    private val _media = MutableStateFlow(MediaState())
    val media: StateFlow<MediaState> = _media.asStateFlow()

    private val _localVideo = MutableStateFlow<VideoTrack?>(null)
    val localVideo: StateFlow<VideoTrack?> = _localVideo.asStateFlow()

    /** 사용자에게 보여줄 알림(토스트) */
    private val _events = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val events: SharedFlow<String> = _events.asSharedFlow()

    // ---- 통화 자원 (rtc 스레드에서만 접근) ----
    private var generation = 0
    private val sessions = mutableMapOf<String, PeerSession>()
    private var audioSource: AudioSource? = null
    private var audioTrack: AudioTrack? = null
    private var videoSource: VideoSource? = null
    private var videoTrack: VideoTrack? = null
    private var capturer: CameraVideoCapturer? = null
    private var textureHelper: SurfaceTextureHelper? = null
    /** 서버가 call-joined 로 참가를 확인했는지 (그 전에는 연결이 끊겨도 기다린다) */
    private var serverJoined = false
    private var ringTimeoutJob: Job? = null
    private var joinTimeoutJob: Job? = null
    /** 이미 끝난 통화 (roomId:startedAt). 푸시 순서가 바뀌어 취소가 먼저 와도 벨이 울리지 않게 */
    private val endedCalls: MutableMap<String, Unit> = java.util.Collections.synchronizedMap(
        object : LinkedHashMap<String, Unit>() {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Unit>?) = size > 50
        }
    )

    private class PeerSession(val peerId: String, val pc: PeerConnection) {
        var remoteSet = false
        val pendingRemoteIce = mutableListOf<IceCandidate>()
        /** offer/answer 를 보낸 뒤에만 내 ICE 후보를 보낸다 (상대가 PeerConnection 을 만들기 전에 도착하지 않도록) */
        var signalReady = false
        val pendingLocalIce = mutableListOf<IceCandidate>()
    }

    init {
        scope.launch { signaling.messages.collect { handleSignal(it) } }
        scope.launch {
            signaling.state.collect {
                // 수신 중인 벨은 연결이 끊겨도 유지한다 (푸시로 온 전화는 연결 전에 울린다)
                if (it !is ConnectionState.Connected && inCall != null && serverJoined) {
                    endCall("서버 연결이 끊어져 통화가 종료되었습니다")
                }
            }
        }
        // 수신 중일 때: 화면에 보이면 앱 안 벨소리, 아니면 전화 알림
        scope.launch {
            var shownRoom: Long? = null
            combine(_state, foreground) { s, fg -> (s as? CallState.Ringing) to fg }
                .distinctUntilChanged()
                .collect { (ringing, fg) ->
                    shownRoom?.let { if (it != ringing?.roomId || fg) notifier.cancelIncomingCall(it) }
                    shownRoom = null
                    when {
                        ringing == null -> audio.stopRinging()
                        fg -> audio.startRinging()
                        else -> {
                            audio.stopRinging()
                            notifier.showIncomingCall(ringing.toIncoming())
                            shownRoom = ringing.roomId
                        }
                    }
                }
        }
    }

    private val inCall: CallState.InCall? get() = _state.value as? CallState.InCall

    // ------------------------------------------------------------------
    // 사용자 동작
    // ------------------------------------------------------------------

    /** 대화방에서 통화 시작 (이미 진행 중인 통화가 있으면 서버가 참가로 처리) */
    fun startCall(roomId: Long, roomName: String, isGroup: Boolean, video: Boolean) = scope.launch {
        if (_state.value != CallState.Idle) return@launch
        enterCall(roomId, roomName, isGroup, video)
        if (!signaling.send(JSONObject().put("type", "call-start").put("roomId", roomId).put("callType", if (video) "video" else "audio"))) {
            endCall("서버에 연결되어 있지 않습니다")
        }
    }

    /** 진행 중인 통화에 참가 */
    fun joinCall(roomId: Long, roomName: String, isGroup: Boolean, video: Boolean) = scope.launch {
        if (_state.value != CallState.Idle) return@launch
        enterCall(roomId, roomName, isGroup, video)
        if (!signaling.send(JSONObject().put("type", "call-join").put("roomId", roomId))) endCall("서버에 연결되어 있지 않습니다")
    }

    fun accept() = scope.launch {
        val r = _state.value as? CallState.Ringing ?: return@launch
        joinWhenConnected(r.roomId, r.roomName, r.isGroup, r.video)
    }

    fun decline() = scope.launch {
        val r = _state.value as? CallState.Ringing ?: return@launch
        signaling.send(JSONObject().put("type", "call-decline").put("roomId", r.roomId))
        endedCalls[r.toIncoming().key] = Unit
        endCall(null)
    }

    // ------------------------------------------------------------------
    // 전화 수신 (WebSocket / 푸시 / 알림)
    // ------------------------------------------------------------------

    /** 벨을 울려도 되는 통화인지 (이미 끝났거나 너무 오래된 통화가 아닌지) */
    fun isRingable(call: IncomingCall): Boolean {
        if (endedCalls.containsKey(call.key)) return false
        // 늦게 도착한 푸시 (기기 시계 오차를 감안해 여유를 둔다)
        return call.startedAt == 0L || System.currentTimeMillis() - call.startedAt < Notifier.RING_TIMEOUT_MS + 30_000
    }

    /** 전화가 왔다 */
    fun onIncoming(call: IncomingCall) = scope.launch {
        if (_state.value != CallState.Idle || !isRingable(call)) return@launch
        _state.value = CallState.Ringing(call.roomId, call.roomName, call.fromName, call.isGroup, call.video, call.startedAt)
        ringTimeoutJob?.cancel()
        ringTimeoutJob = scope.launch {
            delay(Notifier.RING_TIMEOUT_MS)
            val s = _state.value
            if (s is CallState.Ringing && s.roomId == call.roomId) endRinging(s, missed = true)
        }
    }

    /** 푸시로 벨이 멈췄다는 알림을 받음 (다른 곳에서 받음/거절/통화 종료) */
    fun onPushCancel(call: IncomingCall, missed: Boolean) = scope.launch {
        endedCalls[call.key] = Unit
        val s = _state.value
        if (s is CallState.Ringing && s.roomId == call.roomId) endRinging(s, missed)
        else if (missed && !foreground.value) notifier.showMissedCall(call.roomId, missedTitle(call), call.video)
    }

    /** 전화 알림에서 '받기' (앱이 막 시작되어 아직 수신 상태가 아닐 수도 있음) */
    fun acceptIncoming(call: IncomingCall) = scope.launch {
        notifier.cancelIncomingCall(call.roomId)
        when (val s = _state.value) {
            is CallState.Ringing -> if (s.roomId == call.roomId) joinWhenConnected(s.roomId, s.roomName, s.isGroup, s.video)
            CallState.Idle ->
                if (endedCalls.containsKey(call.key)) _events.tryEmit("이미 종료된 통화입니다")
                else joinWhenConnected(call.roomId, call.roomName, call.isGroup, call.video)
            is CallState.InCall -> Unit
        }
    }

    /** 전화 알림에서 '거절' (서버에는 CallActionReceiver 가 REST 로 알린다) */
    fun dismissRinging(call: IncomingCall) = scope.launch {
        endedCalls[call.key] = Unit
        val s = _state.value
        if (s is CallState.Ringing && s.roomId == call.roomId) endCall(null)
    }

    private fun endRinging(s: CallState.Ringing, missed: Boolean) {
        endedCalls[s.toIncoming().key] = Unit
        endCall(if (missed && foreground.value) "부재중 통화: ${s.roomName}" else null)
        if (missed && !foreground.value) notifier.showMissedCall(s.roomId, missedTitle(s.toIncoming()), s.video)
    }

    private fun missedTitle(c: IncomingCall) =
        if (c.isGroup) "${c.roomName} (${c.fromName})" else c.fromName.ifEmpty { c.roomName }

    /** 통화 화면으로 들어가고, 서버에 연결되는 대로 참가를 요청한다 (알림에서 받은 경우 연결 전일 수 있음) */
    private suspend fun joinWhenConnected(roomId: Long, roomName: String, isGroup: Boolean, video: Boolean) {
        enterCall(roomId, roomName, isGroup, video)
        val gen = generation
        val connected = withTimeoutOrNull(CONNECT_WAIT_MS) { signaling.state.first { it is ConnectionState.Connected } }
        if (gen != generation) return
        if (connected == null || !signaling.send(JSONObject().put("type", "call-join").put("roomId", roomId))) {
            endCall("서버에 연결할 수 없습니다")
        }
    }

    fun hangup() = scope.launch {
        val c = inCall ?: return@launch
        signaling.send(JSONObject().put("type", "call-leave").put("roomId", c.roomId))
        endCall(null)
    }

    fun toggleMic() = scope.launch {
        val on = !_media.value.micOn
        audioTrack?.setEnabled(on)
        _media.update { it.copy(micOn = on) }
    }

    fun toggleCamera() = scope.launch {
        val cap = capturer ?: return@launch
        val on = !_media.value.cameraOn
        videoTrack?.setEnabled(on)
        runCatching { if (on) cap.startCapture(VIDEO_WIDTH, VIDEO_HEIGHT, VIDEO_FPS) else cap.stopCapture() }
        _media.update { it.copy(cameraOn = on) }
    }

    fun switchCamera() = scope.launch {
        capturer?.switchCamera(object : CameraVideoCapturer.CameraSwitchHandler {
            override fun onCameraSwitchDone(isFrontCamera: Boolean) {
                _media.update { it.copy(frontCamera = isFrontCamera) }
            }

            override fun onCameraSwitchError(errorDescription: String?) {
                _events.tryEmit("카메라 전환 실패: $errorDescription")
            }
        })
    }

    fun toggleSpeaker() = scope.launch {
        val on = !_media.value.speakerOn
        audio.setSpeaker(on)
        _media.update { it.copy(speakerOn = on) }
    }

    // ------------------------------------------------------------------
    // 서버 메시지
    // ------------------------------------------------------------------

    private suspend fun handleSignal(msg: JSONObject) {
        val roomId = msg.optLong("roomId", -1)
        when (msg.optString("type")) {
            "call-ring" -> onIncoming(
                IncomingCall(
                    roomId = roomId,
                    roomName = msg.optString("roomName"),
                    fromName = msg.optString("fromName"),
                    isGroup = msg.optBoolean("isGroup"),
                    video = msg.optString("callType") == "video",
                    startedAt = msg.optLong("startedAt"),
                )
            )

            "call-joined" -> {
                val c = inCall ?: return
                if (c.roomId != roomId) return
                serverJoined = true
                joinTimeoutJob?.cancel()
                val existing = msg.optJSONArray("participants") ?: JSONArray()
                for (i in 0 until existing.length()) {
                    val p = existing.getJSONObject(i)
                    val id = p.getString("id")
                    addParticipant(id, p.optString("name", id))
                    sendOffer(id)
                }
            }

            "call-peer-joined" -> {
                if (inCall?.roomId != roomId) return
                val u = msg.getJSONObject("user")
                addParticipant(u.getString("id"), u.optString("name", u.getString("id")))
            }

            "call-peer-left" -> {
                if (inCall?.roomId != roomId) return
                val id = msg.getString("userId")
                sessions.remove(id)?.pc?.dispose()
                _state.update { s -> if (s is CallState.InCall) s.copy(participants = s.participants.filter { it.id != id }) else s }
            }

            "call-ended" -> {
                val s = _state.value
                val reason = msg.optString("reason")
                if (s is CallState.Ringing && s.roomId == roomId) {
                    endRinging(s, missed = reason == "missed" || reason == "no_answer" || reason == "canceled")
                } else if (s is CallState.InCall && s.roomId == roomId) {
                    endCall(endReasonText(reason))
                }
            }

            "rtc" -> {
                if (inCall?.roomId != roomId) return
                val from = msg.getString("from")
                when (msg.optString("kind")) {
                    "offer" -> onOffer(from, msg.getString("sdp"))
                    "answer" -> onAnswer(from, msg.getString("sdp"))
                    "ice" -> onRemoteIce(from, msg.optJSONObject("candidate") ?: return)
                }
            }

            "error" -> if (inCall != null && msg.optString("code") == "not_member") endCall(msg.optString("message"))
        }
    }

    private fun endReasonText(reason: String) = when (reason) {
        "declined" -> "상대방이 받지 않았습니다"
        "no_answer" -> "응답이 없습니다"
        "full" -> "통화 인원이 가득 찼습니다"
        "not_found" -> "이미 종료된 통화입니다"
        else -> "통화가 종료되었습니다"
    }

    // ------------------------------------------------------------------
    // WebRTC
    // ------------------------------------------------------------------

    private fun enterCall(roomId: Long, roomName: String, isGroup: Boolean, video: Boolean) {
        generation++
        ringTimeoutJob?.cancel()
        serverJoined = false
        _state.value = CallState.InCall(roomId, roomName, isGroup, video)
        // 서버가 참가를 확인해 주지 않으면 (연결 문제) 정리
        val gen = generation
        joinTimeoutJob?.cancel()
        joinTimeoutJob = scope.launch {
            delay(CONNECT_WAIT_MS + 5_000)
            if (gen == generation && !serverJoined) endCall("서버에 연결할 수 없습니다")
        }
        try {
            setupLocalMedia(video)
        } catch (e: Exception) {
            Log.e(TAG, "local media failed", e)
            _events.tryEmit("카메라/마이크를 열 수 없습니다: ${e.message}")
        }
    }

    private fun addParticipant(id: String, name: String) {
        _state.update { s ->
            if (s is CallState.InCall && s.participants.none { it.id == id }) s.copy(participants = s.participants + Participant(id, name)) else s
        }
    }

    private fun updateParticipant(id: String, change: (Participant) -> Participant) {
        _state.update { s ->
            if (s is CallState.InCall) s.copy(participants = s.participants.map { if (it.id == id) change(it) else it }) else s
        }
    }

    private suspend fun sendOffer(peerId: String) {
        val c = inCall ?: return
        val gen = generation
        try {
            val session = createSession(peerId)
            addLocalTracks(session.pc)
            val offer = session.pc.awaitCreate(offer = true, constraints(c.video))
            session.pc.awaitSet(local = true, offer)
            if (gen != generation) return
            sendRtc(c.roomId, peerId, JSONObject().put("kind", "offer").put("sdp", offer.description))
            markSignalReady(session)
        } catch (e: Exception) {
            Log.e(TAG, "offer to $peerId failed", e)
        }
    }

    private suspend fun onOffer(from: String, sdp: String) {
        val c = inCall ?: return
        val gen = generation
        try {
            // 재접속 등으로 새 offer 가 오면 새로 연결
            sessions.remove(from)?.let {
                updateParticipant(from) { p -> p.copy(videoTrack = null, connected = false) }
                it.pc.dispose()
            }
            val session = createSession(from)
            if (c.participants.none { it.id == from }) addParticipant(from, from)
            session.pc.awaitSet(local = false, SessionDescription(SessionDescription.Type.OFFER, sdp))
            session.remoteSet = true
            drainRemoteIce(session)
            addLocalTracks(session.pc)
            val answer = session.pc.awaitCreate(offer = false, constraints(c.video))
            session.pc.awaitSet(local = true, answer)
            if (gen != generation) return
            sendRtc(c.roomId, from, JSONObject().put("kind", "answer").put("sdp", answer.description))
            markSignalReady(session)
        } catch (e: Exception) {
            Log.e(TAG, "answer to $from failed", e)
        }
    }

    private suspend fun onAnswer(from: String, sdp: String) {
        val session = sessions[from] ?: return
        try {
            session.pc.awaitSet(local = false, SessionDescription(SessionDescription.Type.ANSWER, sdp))
            session.remoteSet = true
            drainRemoteIce(session)
        } catch (e: Exception) {
            Log.e(TAG, "setRemoteDescription(answer) from $from failed", e)
        }
    }

    private fun onRemoteIce(from: String, c: JSONObject) {
        val session = sessions[from] ?: return
        val sdp = c.optString("candidate")
        if (sdp.isEmpty()) return
        val candidate = IceCandidate(if (c.isNull("sdpMid")) null else c.optString("sdpMid"), c.optInt("sdpMLineIndex", 0), sdp)
        if (session.remoteSet) session.pc.addIceCandidate(candidate) else session.pendingRemoteIce += candidate
    }

    private fun createSession(peerId: String): PeerSession {
        val config = PeerConnection.RTCConfiguration(signaling.iceServers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
        }
        val pc = factory.createPeerConnection(config, Observer(generation, peerId)) ?: error("PeerConnection 생성 실패")
        return PeerSession(peerId, pc).also { sessions[peerId] = it }
    }

    private fun drainRemoteIce(s: PeerSession) {
        s.pendingRemoteIce.forEach { s.pc.addIceCandidate(it) }
        s.pendingRemoteIce.clear()
    }

    private fun markSignalReady(s: PeerSession) {
        s.signalReady = true
        val roomId = inCall?.roomId ?: return
        s.pendingLocalIce.forEach { sendIce(roomId, s.peerId, it) }
        s.pendingLocalIce.clear()
    }

    private fun sendIce(roomId: Long, to: String, c: IceCandidate) {
        sendRtc(
            roomId, to,
            JSONObject().put("kind", "ice").put(
                "candidate",
                JSONObject().put("candidate", c.sdp).put("sdpMid", c.sdpMid).put("sdpMLineIndex", c.sdpMLineIndex),
            ),
        )
    }

    private fun sendRtc(roomId: Long, to: String, payload: JSONObject) {
        signaling.send(payload.put("type", "rtc").put("roomId", roomId).put("to", to))
    }

    private fun setupLocalMedia(video: Boolean) {
        audio.start(speakerOn = video)
        _media.value = MediaState(speakerOn = video, cameraOn = video)
        val aSource = factory.createAudioSource(MediaConstraints())
        audioSource = aSource
        audioTrack = factory.createAudioTrack("audio0", aSource)
        if (!video) return

        val cap = createCapturer()
        if (cap == null) {
            _events.tryEmit("사용할 수 있는 카메라가 없습니다")
            _media.update { it.copy(cameraOn = false) }
            return
        }
        val helper = SurfaceTextureHelper.create("CaptureThread", eglBase.eglBaseContext)
        val vSource = factory.createVideoSource(cap.isScreencast)
        cap.initialize(helper, appContext, vSource.capturerObserver)
        cap.startCapture(VIDEO_WIDTH, VIDEO_HEIGHT, VIDEO_FPS)
        capturer = cap
        textureHelper = helper
        videoSource = vSource
        videoTrack = factory.createVideoTrack("video0", vSource).also { _localVideo.value = it }
    }

    /** 같은 로컬 트랙을 모든 PeerConnection 에 보낸다 */
    private fun addLocalTracks(pc: PeerConnection) {
        audioTrack?.let { pc.addTrack(it, listOf(STREAM_ID)) }
        videoTrack?.let { pc.addTrack(it, listOf(STREAM_ID)) }
    }

    private fun createCapturer(): CameraVideoCapturer? {
        val enumerator = if (Camera2Enumerator.isSupported(appContext)) Camera2Enumerator(appContext) else Camera1Enumerator(true)
        val names = enumerator.deviceNames
        val name = names.firstOrNull { enumerator.isFrontFacing(it) } ?: names.firstOrNull() ?: return null
        _media.update { it.copy(frontCamera = enumerator.isFrontFacing(name)) }
        return enumerator.createCapturer(name, null)
    }

    private fun createFactory(): PeerConnectionFactory {
        PeerConnectionFactory.initialize(
            PeerConnectionFactory.InitializationOptions.builder(appContext).createInitializationOptions()
        )
        val adm = JavaAudioDeviceModule.builder(appContext)
            .setUseHardwareAcousticEchoCanceler(true)
            .setUseHardwareNoiseSuppressor(true)
            .createAudioDeviceModule()
        return PeerConnectionFactory.builder()
            .setAudioDeviceModule(adm)
            .setVideoEncoderFactory(DefaultVideoEncoderFactory(eglBase.eglBaseContext, true, true))
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(eglBase.eglBaseContext))
            .createPeerConnectionFactory()
    }

    private fun constraints(video: Boolean) = MediaConstraints().apply {
        mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveAudio", "true"))
        mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveVideo", video.toString()))
    }

    /** 통화 자원 해제 (rtc 스레드) */
    private fun endCall(reason: String?) {
        generation++
        ringTimeoutJob?.cancel()
        joinTimeoutJob?.cancel()
        serverJoined = false
        audio.stopRinging()
        _localVideo.value = null
        _state.value = CallState.Idle
        sessions.values.forEach { it.pc.dispose() }
        sessions.clear()
        runCatching { capturer?.stopCapture() }
        capturer?.dispose()
        capturer = null
        runCatching { videoTrack?.dispose() }
        runCatching { audioTrack?.dispose() }
        videoTrack = null
        audioTrack = null
        videoSource?.dispose()
        videoSource = null
        audioSource?.dispose()
        audioSource = null
        textureHelper?.dispose()
        textureHelper = null
        audio.stop()
        _media.value = MediaState()
        reason?.let { _events.tryEmit(it) }
    }

    private inner class Observer(private val gen: Int, private val peerId: String) : PeerConnection.Observer {
        override fun onIceCandidate(candidate: IceCandidate) {
            scope.launch {
                if (gen != generation) return@launch
                val s = sessions[peerId] ?: return@launch
                val roomId = inCall?.roomId ?: return@launch
                if (s.signalReady) sendIce(roomId, peerId, candidate) else s.pendingLocalIce += candidate
            }
        }

        override fun onConnectionChange(newState: PeerConnection.PeerConnectionState) {
            Log.d(TAG, "[$peerId] connection: $newState")
            scope.launch {
                if (gen != generation) return@launch
                when (newState) {
                    PeerConnection.PeerConnectionState.CONNECTED -> {
                        updateParticipant(peerId) { it.copy(connected = true) }
                        _state.update { s ->
                            if (s is CallState.InCall && s.connectedAt == null) s.copy(connectedAt = SystemClock.elapsedRealtime()) else s
                        }
                    }
                    PeerConnection.PeerConnectionState.DISCONNECTED,
                    PeerConnection.PeerConnectionState.FAILED -> updateParticipant(peerId) { it.copy(connected = false) }
                    else -> Unit
                }
            }
        }

        override fun onTrack(transceiver: RtpTransceiver) {
            val track = transceiver.receiver.track()
            if (track is VideoTrack) {
                scope.launch { if (gen == generation) updateParticipant(peerId) { it.copy(videoTrack = track) } }
            }
        }

        override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) = Unit
        override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) = Unit
        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) = Unit
        override fun onAddStream(stream: MediaStream) = Unit
        override fun onRemoveStream(stream: MediaStream) = Unit
        override fun onDataChannel(channel: DataChannel) = Unit
        override fun onRenegotiationNeeded() = Unit
    }

    companion object {
        private const val TAG = "CallManager"
        private const val STREAM_ID = "local"
        // 다자간 메시 방식이라 참가자 수만큼 업로드하므로 해상도를 낮춰 둔다
        private const val VIDEO_WIDTH = 960
        private const val VIDEO_HEIGHT = 540
        private const val VIDEO_FPS = 24
        /** 알림에서 전화를 받았을 때 서버 연결을 기다리는 최대 시간 */
        private const val CONNECT_WAIT_MS = 15_000L
    }
}

// ---- SdpObserver 를 코루틴으로 감싸는 헬퍼 ----

private open class SdpAdapter : SdpObserver {
    override fun onCreateSuccess(sdp: SessionDescription?) = Unit
    override fun onSetSuccess() = Unit
    override fun onCreateFailure(error: String?) = Unit
    override fun onSetFailure(error: String?) = Unit
}

private suspend fun PeerConnection.awaitCreate(offer: Boolean, constraints: MediaConstraints): SessionDescription =
    suspendCancellableCoroutine { cont ->
        val observer = object : SdpAdapter() {
            override fun onCreateSuccess(sdp: SessionDescription?) {
                if (sdp != null) cont.resume(sdp) else cont.resumeWithException(IllegalStateException("빈 SDP"))
            }

            override fun onCreateFailure(error: String?) {
                cont.resumeWithException(IllegalStateException(error ?: "SDP 생성 실패"))
            }
        }
        if (offer) createOffer(observer, constraints) else createAnswer(observer, constraints)
    }

private suspend fun PeerConnection.awaitSet(local: Boolean, sdp: SessionDescription): Unit =
    suspendCancellableCoroutine { cont ->
        val observer = object : SdpAdapter() {
            override fun onSetSuccess() = cont.resume(Unit)
            override fun onSetFailure(error: String?) {
                cont.resumeWithException(IllegalStateException(error ?: "SDP 설정 실패"))
            }
        }
        if (local) setLocalDescription(observer, sdp) else setRemoteDescription(observer, sdp)
    }
