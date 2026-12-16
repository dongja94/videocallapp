package com.example.videocall.push

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.content.ContextCompat
import com.example.videocall.MainActivity
import com.example.videocall.R

/** 전화가 오는 중인 통화 (푸시, WebSocket, 알림 Intent 사이에서 주고받는 정보) */
data class IncomingCall(
    val roomId: Long,
    val roomName: String,
    val fromName: String,
    val isGroup: Boolean,
    val video: Boolean,
    /** 서버 기준 통화 시작 시각 (같은 통화인지 구분) */
    val startedAt: Long,
) {
    val key: String get() = "$roomId:$startedAt"

    fun putTo(intent: Intent): Intent = intent
        .putExtra(Notifier.EXTRA_ROOM_ID, roomId)
        .putExtra(Notifier.EXTRA_ROOM_NAME, roomName)
        .putExtra(Notifier.EXTRA_FROM_NAME, fromName)
        .putExtra(Notifier.EXTRA_IS_GROUP, isGroup)
        .putExtra(Notifier.EXTRA_VIDEO, video)
        .putExtra(Notifier.EXTRA_STARTED_AT, startedAt)

    companion object {
        fun from(intent: Intent): IncomingCall? {
            val roomId = intent.getLongExtra(Notifier.EXTRA_ROOM_ID, -1)
            if (roomId < 0) return null
            return IncomingCall(
                roomId = roomId,
                roomName = intent.getStringExtra(Notifier.EXTRA_ROOM_NAME).orEmpty(),
                fromName = intent.getStringExtra(Notifier.EXTRA_FROM_NAME).orEmpty(),
                isGroup = intent.getBooleanExtra(Notifier.EXTRA_IS_GROUP, false),
                video = intent.getBooleanExtra(Notifier.EXTRA_VIDEO, false),
                startedAt = intent.getLongExtra(Notifier.EXTRA_STARTED_AT, 0),
            )
        }

        /** FCM data 메시지 (값은 모두 문자열) */
        fun from(data: Map<String, String>): IncomingCall? {
            val roomId = data["roomId"]?.toLongOrNull() ?: return null
            return IncomingCall(
                roomId = roomId,
                roomName = data["roomName"].orEmpty(),
                fromName = data["fromName"].orEmpty(),
                isGroup = data["isGroup"] == "true",
                video = data["callType"] == "video",
                startedAt = data["startedAt"]?.toLongOrNull() ?: 0,
            )
        }
    }
}

/**
 * 시스템 알림. 채널: 전화(벨소리 반복, 전체 화면), 부재중 전화, 메시지.
 * 알림은 대화방마다 하나씩 (tag + 방 id) 두어서 같은 알림을 여러 번 올려도 겹치지 않는다.
 */
class Notifier(private val context: Context) {
    private val nm = NotificationManagerCompat.from(context)
    private val systemNm = context.getSystemService(NotificationManager::class.java)

    init {
        createChannels()
    }

    private fun createChannels() {
        val calls = NotificationChannel(CH_CALLS, "수신 전화", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "앱이 꺼져 있거나 다른 앱을 쓰는 중에 오는 전화"
            setSound(
                Settings.System.DEFAULT_RINGTONE_URI,
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build(),
            )
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 800, 800)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        val missed = NotificationChannel(CH_MISSED, "부재중 전화", NotificationManager.IMPORTANCE_DEFAULT)
        val messages = NotificationChannel(CH_MESSAGES, "메시지", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "새 메시지"
        }
        systemNm.createNotificationChannels(listOf(calls, missed, messages))
    }

    /** 알림을 올릴 수 있는지 (Android 13 이상은 사용자 허용 필요) */
    fun canPost(): Boolean =
        nm.areNotificationsEnabled() &&
            (Build.VERSION.SDK_INT < 33 ||
                ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)

    /** 잠금 화면에서 전화 화면을 바로 띄울 수 있는지 (Android 14 이상은 사용자 허용 필요할 수 있음) */
    fun canUseFullScreen(): Boolean = Build.VERSION.SDK_INT < 34 || systemNm.canUseFullScreenIntent()

    // ------------------------------------------------------------------
    // 전화
    // ------------------------------------------------------------------

    fun showIncomingCall(call: IncomingCall) {
        if (!canPost()) return
        val id = idFor(call.roomId)
        val showIntent = PendingIntent.getActivity(
            context, requestCode(call.roomId, 0),
            call.putTo(Intent(context, MainActivity::class.java).setAction(ACTION_SHOW_INCOMING))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val answerIntent = PendingIntent.getActivity(
            context, requestCode(call.roomId, 1),
            call.putTo(Intent(context, MainActivity::class.java).setAction(ACTION_ACCEPT_CALL))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val declineIntent = PendingIntent.getBroadcast(
            context, requestCode(call.roomId, 2),
            call.putTo(Intent(context, CallActionReceiver::class.java).setAction(ACTION_DECLINE_CALL)),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val kind = if (call.video) "영상통화" else "음성통화"
        val caller = Person.Builder()
            .setName((if (call.isGroup) call.roomName else call.fromName).ifEmpty { "알 수 없음" })
            .setImportant(true)
            .build()
        val text = if (call.isGroup) "${call.fromName}님이 그룹 ${kind}를 걸었습니다" else "$kind 수신 중"

        val notification = NotificationCompat.Builder(context, CH_CALLS)
            .setSmallIcon(R.drawable.ic_stat_call)
            .setContentTitle(caller.name)
            .setContentText(text)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setOnlyAlertOnce(true)
            .setContentIntent(showIntent)
            .setFullScreenIntent(showIntent, true)
            .setTimeoutAfter(RING_TIMEOUT_MS)
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, declineIntent, answerIntent).setIsVideo(call.video))
            .build()
        // 받거나 거절할 때까지 벨소리를 반복
        notification.flags = notification.flags or Notification.FLAG_INSISTENT
        notifySafely(TAG_CALL, id, notification)
    }

    fun cancelIncomingCall(roomId: Long) = nm.cancel(TAG_CALL, idFor(roomId))

    fun showMissedCall(roomId: Long, title: String, video: Boolean) {
        if (!canPost()) return
        val kind = if (video) "영상통화" else "음성통화"
        val notification = NotificationCompat.Builder(context, CH_MISSED)
            .setSmallIcon(R.drawable.ic_stat_missed)
            .setContentTitle("부재중 $kind")
            .setContentText(title)
            .setCategory(NotificationCompat.CATEGORY_MISSED_CALL)
            .setAutoCancel(true)
            .setContentIntent(openRoomIntent(roomId, 3))
            .build()
        notifySafely(TAG_MISSED, idFor(roomId), notification)
    }

    // ------------------------------------------------------------------
    // 메시지
    // ------------------------------------------------------------------

    /** 대화방별 알림에 메시지를 이어 붙인다 (최근 [MAX_LINES]개) */
    fun showMessage(
        roomId: Long,
        roomName: String,
        isGroup: Boolean,
        senderName: String,
        body: String,
        createdAt: Long,
        unread: Int,
    ) {
        if (!canPost()) return
        val id = idFor(roomId)
        val existing = runCatching {
            systemNm.activeNotifications.firstOrNull { it.tag == TAG_MESSAGE && it.id == id }?.notification
        }.getOrNull()
        val style = existing?.let { NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(it) }
            ?: NotificationCompat.MessagingStyle(Person.Builder().setName("나").build())
        style.setGroupConversation(isGroup)
        style.setConversationTitle(if (isGroup) roomName else null)
        style.addMessage(body, createdAt, Person.Builder().setName(senderName.ifEmpty { roomName }).build())
        while (style.messages.size > MAX_LINES) style.messages.removeAt(0)

        val notification = NotificationCompat.Builder(context, CH_MESSAGES)
            .setSmallIcon(R.drawable.ic_stat_message)
            .setContentTitle(roomName)
            .setContentText(if (isGroup) "$senderName: $body" else body)
            .setStyle(style)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setWhen(createdAt)
            .setShowWhen(true)
            .setNumber(unread)
            .setAutoCancel(true)
            .setContentIntent(openRoomIntent(roomId, 4))
            .build()
        notifySafely(TAG_MESSAGE, id, notification)
    }

    /** 대화방을 열면 그 방의 메시지/부재중 알림을 지운다 */
    fun cancelRoom(roomId: Long) {
        nm.cancel(TAG_MESSAGE, idFor(roomId))
        nm.cancel(TAG_MISSED, idFor(roomId))
    }

    fun cancelAll() = nm.cancelAll()

    // ------------------------------------------------------------------

    private fun openRoomIntent(roomId: Long, slot: Int) = PendingIntent.getActivity(
        context, requestCode(roomId, slot),
        Intent(context, MainActivity::class.java).setAction(ACTION_OPEN_ROOM).putExtra(EXTRA_ROOM_ID, roomId)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    private fun notifySafely(tag: String, id: Int, notification: Notification) {
        try {
            nm.notify(tag, id, notification)
        } catch (e: SecurityException) {
            // 알림 권한이 없음
        }
    }

    companion object {
        const val CH_CALLS = "incoming_calls"
        const val CH_MISSED = "missed_calls"
        const val CH_MESSAGES = "messages"

        const val ACTION_OPEN_ROOM = "com.example.videocall.OPEN_ROOM"
        const val ACTION_SHOW_INCOMING = "com.example.videocall.SHOW_INCOMING"
        const val ACTION_ACCEPT_CALL = "com.example.videocall.ACCEPT_CALL"
        const val ACTION_DECLINE_CALL = "com.example.videocall.DECLINE_CALL"

        const val EXTRA_ROOM_ID = "roomId"
        const val EXTRA_ROOM_NAME = "roomName"
        const val EXTRA_FROM_NAME = "fromName"
        const val EXTRA_IS_GROUP = "isGroup"
        const val EXTRA_VIDEO = "video"
        const val EXTRA_STARTED_AT = "startedAt"

        private const val TAG_CALL = "call"
        private const val TAG_MISSED = "missed"
        private const val TAG_MESSAGE = "msg"
        private const val MAX_LINES = 8
        const val RING_TIMEOUT_MS = 45_000L

        private fun idFor(roomId: Long) = (roomId % Int.MAX_VALUE).toInt()
        private fun requestCode(roomId: Long, slot: Int) = ((roomId * 8 + slot) % Int.MAX_VALUE).toInt()
    }
}
