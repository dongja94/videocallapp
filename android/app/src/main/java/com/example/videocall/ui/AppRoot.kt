package com.example.videocall.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.example.videocall.NotificationAction
import com.example.videocall.VideoCallApp
import com.example.videocall.call.CallState
import com.example.videocall.model.Room
import kotlinx.coroutines.launch

/** 화면 이동 상태 */
sealed interface Route {
    data object Home : Route
    data class Chat(val roomId: Long) : Route
    data object NewGroup : Route
    data class Invite(val roomId: Long) : Route
    data object Profile : Route
    data object MyQr : Route
}

@Composable
fun AppRoot(app: VideoCallApp) {
    val session by app.auth.session.collectAsStateWithLifecycle()
    val conn by app.signaling.state.collectAsStateWithLifecycle()
    val call by app.callManager.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val requirePermissions = rememberPermissionGate()
    var route by remember { mutableStateOf<Route>(Route.Home) }
    val homeTab = rememberSaveable { mutableStateOf(1) }
    val pending by app.pendingAction.collectAsStateWithLifecycle()
    val foreground by app.foreground.collectAsStateWithLifecycle()

    LaunchedEffect(Unit) {
        app.callManager.events.collect { Toast.makeText(context, it, Toast.LENGTH_SHORT).show() }
    }
    LaunchedEffect(Unit) {
        app.chat.errors.collect { Toast.makeText(context, it, Toast.LENGTH_SHORT).show() }
    }
    LaunchedEffect(session) { if (session == null) route = Route.Home }

    // ---- QR 로 친구 추가 ----
    /** 기본 카메라 앱 등에서 친구 추가 링크로 열렸을 때 확인을 받을 아이디 */
    var confirmAddFriend by remember { mutableStateOf<String?>(null) }
    fun addFriendFromQr(userId: String) {
        val me = session ?: return
        if (userId == me.userId) {
            Toast.makeText(context, "내 QR 코드입니다. 친구의 QR 코드를 스캔하세요", Toast.LENGTH_SHORT).show()
            return
        }
        scope.launch {
            val already = app.chat.contacts.value.any { it.id == userId }
            runCatching { app.chat.addContact(userId) }
                .onSuccess {
                    val msg = if (already) "${it.displayName}님은 이미 친구입니다" else "${it.displayName}님을 친구로 추가했습니다"
                    Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                    if (route == Route.MyQr) route = Route.Home
                }
                .onFailure { Toast.makeText(context, it.message, Toast.LENGTH_SHORT).show() }
        }
    }
    val scanFriendQr = rememberFriendQrScanner(
        onUserId = { addFriendFromQr(it) },
        onInvalid = { Toast.makeText(context, "친구 추가용 QR 코드가 아닙니다", Toast.LENGTH_SHORT).show() },
    )

    // 알림을 눌러 열린 경우
    LaunchedEffect(pending, session) {
        val action = pending ?: return@LaunchedEffect
        // 로그인 전이면 로그인한 뒤에 처리한다 (session 이 바뀌면 다시 실행됨)
        if (session == null) return@LaunchedEffect
        app.pendingAction.value = null
        when (action) {
            is NotificationAction.OpenRoom -> route = Route.Chat(action.roomId)
            is NotificationAction.AddFriend -> confirmAddFriend = action.userId
            is NotificationAction.JoinMeeting -> scope.launch {
                runCatching { app.chat.joinByCode(action.code) }
                    .onSuccess { homeTab.value = if (it.meeting) 2 else 1; route = Route.Chat(it.id) }
                    .onFailure { Toast.makeText(context, it.message, Toast.LENGTH_SHORT).show() }
            }
            is NotificationAction.ShowIncoming -> Unit // 수신 화면은 통화 상태로 표시됨
            is NotificationAction.AcceptCall -> requirePermissions(
                callPermissions(action.call.video),
                { app.callManager.acceptIncoming(action.call) },
                {
                    app.callManager.dismissRinging(action.call)
                    scope.launch { runCatching { app.api.post("/api/rooms/${action.call.roomId}/decline-call") } }
                },
            )
        }
    }
    // 대화방을 열면 그 방의 알림을 지운다
    LaunchedEffect(route) { (route as? Route.Chat)?.let { app.notifier.cancelRoom(it.roomId) } }

    // 알림 권한 (Android 13 이상): 로그인 후 한 번 요청
    var notifyPermissionAsked by remember { mutableStateOf(false) }
    var permissionVersion by remember { mutableStateOf(0) }
    val notifyPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { permissionVersion++ }
    LaunchedEffect(session != null) {
        if (session != null && !notifyPermissionAsked && Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            notifyPermissionAsked = true
            notifyPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
    // 앱이 꺼져 있을 때 전화를 받을 수 없는 설정이면 안내 (설정에서 돌아오면 다시 확인)
    val notice: Pair<String, (() -> Unit)?>? = remember(foreground, permissionVersion) {
        val pkg = context.packageName
        when {
            !app.pushRegistrar.available -> "푸시 알림이 설정되지 않아 앱이 꺼져 있으면 전화와 메시지를 받을 수 없습니다" to null
            !app.notifier.canPost() -> "알림이 꺼져 있어 앱이 꺼져 있으면 전화와 메시지를 받을 수 없습니다" to {
                context.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, pkg))
            }
            !app.notifier.canUseFullScreen() -> "잠금 화면에 전화 화면을 띄우려면 전체 화면 알림을 허용하세요" to {
                if (Build.VERSION.SDK_INT >= 34) {
                    context.startActivity(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:$pkg")))
                }
            }
            else -> null
        }
    }
    KeepScreenOn(call != CallState.Idle)

    /** 대화방에서 통화 시작 (진행 중인 통화가 있으면 참가) */
    fun startOrJoinCall(room: Room, video: Boolean) {
        val active = room.activeCall
        val useVideo = active?.video ?: video
        requirePermissions(callPermissions(useVideo), {
            if (active != null) app.callManager.joinCall(room.id, room.name, room.isGroup, useVideo)
            else app.callManager.startCall(room.id, room.name, room.isGroup, useVideo)
        }, {})
    }

    val s = session
    val c = call
    when {
        s == null -> AuthScreen(app.auth, app.prefs, conn)

        c is CallState.Ringing -> IncomingCallScreen(
            state = c,
            onAccept = { requirePermissions(callPermissions(c.video), { app.callManager.accept() }, { app.callManager.decline() }) },
            onDecline = { app.callManager.decline() },
        )

        c is CallState.InCall -> CallScreen(app.callManager, c)

        else -> when (val r = route) {
            Route.Home -> HomeScreen(
                session = s,
                connection = conn,
                chat = app.chat,
                onOpenRoom = { route = Route.Chat(it) },
                onNewGroup = { route = Route.NewGroup },
                onCallContact = { userId, video ->
                    scope.launch {
                        runCatching { app.chat.openDirect(userId) }
                            .onSuccess { startOrJoinCall(it, video) }
                            .onFailure { Toast.makeText(context, it.message, Toast.LENGTH_SHORT).show() }
                    }
                },
                onReconnect = { app.signaling.connect(s.token) },
                onProfile = { route = Route.Profile },
                onMyQr = { route = Route.MyQr },
                onScanQr = scanFriendQr,
                tabState = homeTab,
                onStartMeeting = { room ->
                    // 통화 화면을 닫으면 회의방으로 돌아오도록 먼저 방을 연다
                    route = Route.Chat(room.id)
                    startOrJoinCall(room, true)
                },
                notice = notice?.first,
                onNotice = notice?.second,
            )

            is Route.Chat -> {
                BackHandler { route = Route.Home }
                ChatScreen(
                    roomId = r.roomId,
                    chat = app.chat,
                    myId = s.userId,
                    connection = conn,
                    onBack = { route = Route.Home },
                    onCall = { room, video -> startOrJoinCall(room, video) },
                    onInvite = { route = Route.Invite(r.roomId) },
                    onLeft = { route = Route.Home },
                )
            }

            Route.Profile -> {
                BackHandler { route = Route.Home }
                ProfileScreen(session = s, auth = app.auth, onBack = { route = Route.Home })
            }

            Route.MyQr -> {
                BackHandler { route = Route.Home }
                MyQrScreen(session = s, onBack = { route = Route.Home }, onScan = scanFriendQr)
            }

            Route.NewGroup -> {
                BackHandler { route = Route.Home }
                PickContactsScreen(
                    title = "단체방 만들기",
                    contacts = app.chat.contacts.collectAsStateWithLifecycle().value,
                    exclude = emptySet(),
                    askName = true,
                    confirmLabel = "만들기",
                    onCancel = { route = Route.Home },
                    onConfirm = { ids, name ->
                        val room = app.chat.createGroup(ids, name)
                        route = Route.Chat(room.id)
                    },
                )
            }

            is Route.Invite -> {
                BackHandler { route = Route.Chat(r.roomId) }
                val room = app.chat.room(r.roomId)
                PickContactsScreen(
                    title = "친구 초대",
                    contacts = app.chat.contacts.collectAsStateWithLifecycle().value,
                    exclude = room?.members?.map { it.id }?.toSet() ?: emptySet(),
                    askName = false,
                    confirmLabel = "초대",
                    onCancel = { route = Route.Chat(r.roomId) },
                    onConfirm = { ids, _ ->
                        app.chat.invite(r.roomId, ids)
                        route = Route.Chat(r.roomId)
                    },
                )
            }
        }
    }

    confirmAddFriend?.let { id ->
        if (s == null) return@let
        AlertDialog(
            onDismissRequest = { confirmAddFriend = null },
            title = { Text("친구 추가") },
            text = { Text("@$id 님을 친구로 추가할까요?") },
            confirmButton = { TextButton(onClick = { confirmAddFriend = null; addFriendFromQr(id) }) { Text("추가") } },
            dismissButton = { TextButton(onClick = { confirmAddFriend = null }) { Text("취소") } },
        )
    }
}
