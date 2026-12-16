package com.example.videocall.push

import android.util.Log
import com.example.videocall.VideoCallApp
import com.example.videocall.call.CallState
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * FCM 수신. 서버는 앱이 꺼져 있거나 백그라운드일 때만 보낸다 (server/push.js).
 *   type=message      새 메시지 -> 대화방 알림
 *   type=call         전화 수신 -> 전체 화면 전화 알림 + 통화 상태를 '수신 중'으로
 *   type=call-cancel  벨이 멈춤(받음/거절/종료) -> 전화 알림 제거, 놓친 전화면 부재중 알림
 */
class PushService : FirebaseMessagingService() {
    private val app get() = application as VideoCallApp

    override fun onNewToken(token: String) {
        app.pushRegistrar.onNewToken(token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val data = message.data
        Log.d(TAG, "push ${data["type"]} room=${data["roomId"]}")
        if (app.auth.session.value == null) return // 로그아웃 상태
        val foreground = app.foreground.value

        when (data["type"]) {
            "message" -> {
                val roomId = data["roomId"]?.toLongOrNull() ?: return
                if (foreground) return // 화면을 보고 있으면 앱 안에서 표시 (안 읽은 수)
                app.notifier.showMessage(
                    roomId = roomId,
                    roomName = data["roomName"].orEmpty(),
                    isGroup = data["isGroup"] == "true",
                    senderName = data["senderName"].orEmpty(),
                    body = data["body"].orEmpty(),
                    createdAt = data["createdAt"]?.toLongOrNull() ?: System.currentTimeMillis(),
                    unread = data["unread"]?.toIntOrNull() ?: 0,
                )
            }

            "call" -> {
                val call = IncomingCall.from(data) ?: return
                // 프로세스가 곧 멈출 수 있으므로 알림은 여기서 바로 올린다 (같은 방 알림은 덮어쓰기라 겹치지 않음)
                if (!foreground && app.callManager.state.value == CallState.Idle && app.callManager.isRingable(call)) {
                    app.notifier.showIncomingCall(call)
                }
                app.callManager.onIncoming(call)
            }

            "call-cancel" -> {
                val roomId = data["roomId"]?.toLongOrNull() ?: return
                app.callManager.onPushCancel(
                    call = IncomingCall.from(data) ?: return,
                    missed = data["reason"] == "missed",
                )
                app.notifier.cancelIncomingCall(roomId)
            }
        }
    }

    companion object {
        private const val TAG = "PushService"
    }
}
