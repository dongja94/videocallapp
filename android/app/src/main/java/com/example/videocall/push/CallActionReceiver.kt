package com.example.videocall.push

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.example.videocall.VideoCallApp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/** 전화 알림의 '거절' 버튼. 서버 연결 여부와 상관없이 REST API 로 거절한다. */
class CallActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Notifier.ACTION_DECLINE_CALL) return
        val call = IncomingCall.from(intent) ?: return
        val app = context.applicationContext as VideoCallApp
        app.notifier.cancelIncomingCall(call.roomId)
        app.callManager.dismissRinging(call)
        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                runCatching { app.api.post("/api/rooms/${call.roomId}/decline-call") }
            } finally {
                pending.finish()
            }
        }
    }
}
