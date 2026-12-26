package com.example.videocall.ui

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.ExitToApp
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.Link
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PersonAdd
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.example.videocall.chat.ChatRepository
import com.example.videocall.model.Message
import com.example.videocall.model.Room
import com.example.videocall.signaling.ConnectionState
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(
    roomId: Long,
    chat: ChatRepository,
    myId: String,
    connection: ConnectionState,
    onBack: () -> Unit,
    onCall: (Room, video: Boolean) -> Unit,
    onInvite: () -> Unit,
    onLeft: () -> Unit,
) {
    val rooms by chat.rooms.collectAsStateWithLifecycle()
    val allMessages by chat.messages.collectAsStateWithLifecycle()
    val room = rooms.firstOrNull { it.id == roomId }
    val messages = allMessages[roomId].orEmpty()
    var input by rememberSaveable { mutableStateOf("") }
    var menu by remember { mutableStateOf(false) }
    var confirmLeave by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val listState = rememberLazyListState()

    // 화면에 열려 있는 동안 새 메시지는 바로 읽음 처리
    DisposableEffect(roomId) {
        chat.openRoomId = roomId
        onDispose { if (chat.openRoomId == roomId) chat.openRoomId = null }
    }
    LaunchedEffect(roomId) { chat.loadMessages(roomId) }
    // 새 메시지가 오면 맨 아래로
    LaunchedEffect(messages.lastOrNull()?.let { it.id to it.clientId }) {
        if (messages.isNotEmpty()) listState.animateScrollToItem(0)
    }
    // 맨 위까지 올리면 이전 메시지 불러오기 (reverseLayout 이므로 마지막 인덱스가 가장 오래된 메시지)
    val atTop by remember { derivedStateOf { listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index == listState.layoutInfo.totalItemsCount - 1 } }
    LaunchedEffect(atTop, messages.size) {
        if (atTop && messages.isNotEmpty() && chat.canLoadMore(roomId)) chat.loadOlder(roomId)
    }

    if (room == null) {
        // 방에서 나갔거나 목록에서 사라짐
        // (알림을 눌러 앱을 막 시작한 경우 목록을 불러온 뒤에 판단)
        LaunchedEffect(rooms.isNotEmpty()) { if (rooms.isNotEmpty()) onLeft() }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "뒤로") } },
                title = {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(room?.name ?: "", maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                        if (room?.isGroup == true) Text("  ${room.members.size}", fontSize = 15.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                },
                actions = {
                    if (room != null) {
                        IconButton(onClick = { onCall(room, false) }) { Icon(Icons.Default.Call, "음성통화") }
                        IconButton(onClick = { onCall(room, true) }) { Icon(Icons.Default.Videocam, "영상통화") }
                        if (room.isGroup) {
                            Box {
                                IconButton(onClick = { menu = true }) { Icon(Icons.Default.MoreVert, "메뉴") }
                                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                                    DropdownMenuItem(
                                        text = { Text(if (room.inviteCode != null) "초대 링크 공유" else "초대 링크 만들기") },
                                        leadingIcon = { Icon(Icons.Default.Link, null) },
                                        onClick = {
                                            menu = false
                                            scope.launch {
                                                runCatching { room.inviteCode ?: chat.createLink(room.id).inviteCode }
                                                    .onSuccess { code -> if (code != null) shareInviteLink(context, room.name, code, room.meeting) }
                                                    .onFailure { Toast.makeText(context, it.message, Toast.LENGTH_SHORT).show() }
                                            }
                                        },
                                    )
                                    DropdownMenuItem(
                                        text = { Text("친구 초대") },
                                        leadingIcon = { Icon(Icons.Default.PersonAdd, null) },
                                        onClick = { menu = false; onInvite() },
                                    )
                                    DropdownMenuItem(
                                        text = { Text("대화방 나가기") },
                                        leadingIcon = { Icon(Icons.AutoMirrored.Filled.ExitToApp, null) },
                                        onClick = { menu = false; confirmLeave = true },
                                    )
                                }
                            }
                        }
                    }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).imePadding()) {
            if (connection !is ConnectionState.Connected) StatusBanner("서버에 연결되어 있지 않습니다", null)
            room?.activeCall?.let { call ->
                Row(
                    Modifier.fillMaxWidth().background(Color(0xFF1D3B26)).padding(horizontal = 16.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        "${if (call.video) "영상" else "음성"}통화 중 · ${call.participants.size}명",
                        Modifier.weight(1f),
                        color = Color.White,
                    )
                    Button(onClick = { onCall(room, call.video) }, colors = ButtonDefaults.buttonColors(containerColor = Green)) { Text("참여") }
                }
            }

            LazyColumn(
                state = listState,
                reverseLayout = true,
                modifier = Modifier.weight(1f).fillMaxWidth(),
                contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                val reversed = messages.asReversed()
                itemsIndexed(reversed, key = { _, m -> m.clientId ?: "m${m.id}" }) { i, m ->
                    // reverseLayout: i+1 이 바로 앞(위) 메시지
                    val prev = reversed.getOrNull(i + 1)
                    val showName = room?.isGroup == true && m.kind == "text" && m.senderId != myId &&
                        (prev == null || prev.senderId != m.senderId || prev.kind != "text")
                    MessageItem(m, mine = m.senderId == myId, showName = showName)
                }
            }

            Row(Modifier.fillMaxWidth().padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(
                    value = input,
                    onValueChange = { input = it.take(2000) },
                    placeholder = { Text("메시지 입력") },
                    maxLines = 4,
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(8.dp))
                IconButton(
                    enabled = input.isNotBlank() && room != null,
                    onClick = {
                        chat.send(roomId, input)
                        input = ""
                    },
                ) { Icon(Icons.AutoMirrored.Filled.Send, "보내기", tint = if (input.isNotBlank()) Green else Color.Gray) }
            }
        }
    }

    if (confirmLeave) {
        AlertDialog(
            onDismissRequest = { confirmLeave = false },
            title = { Text("대화방 나가기") },
            text = { Text("대화방을 나가면 대화 내용을 더 이상 볼 수 없습니다.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmLeave = false
                    scope.launch {
                        runCatching { chat.leave(roomId) }
                            .onSuccess { onLeft() }
                            .onFailure { Toast.makeText(context, it.message, Toast.LENGTH_SHORT).show() }
                    }
                }) { Text("나가기") }
            },
            dismissButton = { TextButton(onClick = { confirmLeave = false }) { Text("취소") } },
        )
    }
}

@Composable
private fun MessageItem(m: Message, mine: Boolean, showName: Boolean) {
    if (m.kind == "system") {
        Box(Modifier.fillMaxWidth().padding(vertical = 4.dp), contentAlignment = Alignment.Center) {
            Text(
                m.body,
                fontSize = 13.sp,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier
                    .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f), RoundedCornerShape(10.dp))
                    .padding(horizontal = 10.dp, vertical = 3.dp),
            )
        }
        return
    }
    Column(Modifier.fillMaxWidth(), horizontalAlignment = if (mine) Alignment.End else Alignment.Start) {
        if (showName) {
            Text(m.senderName ?: m.senderId ?: "", fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(start = 4.dp, top = 6.dp, bottom = 2.dp))
        }
        Row(verticalAlignment = Alignment.Bottom) {
            if (mine) TimeLabel(m)
            Text(
                m.body,
                color = Color.White,
                modifier = Modifier
                    .widthIn(max = 300.dp)
                    .background(if (mine) Color(0xFF3B6EF5) else Color(0xFF2A2D33), RoundedCornerShape(14.dp))
                    .padding(horizontal = 12.dp, vertical = 8.dp),
            )
            if (!mine) TimeLabel(m)
        }
    }
}

@Composable
private fun TimeLabel(m: Message) {
    Text(
        if (m.pending) "전송 중" else formatMessageTime(m.createdAt),
        fontSize = 11.sp,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 6.dp),
    )
}

/** 초대 링크를 다른 앱(메신저, 메일 등)으로 보낸다 */
private fun shareInviteLink(context: android.content.Context, roomName: String, code: String, meeting: Boolean) {
    val url = "${com.example.videocall.BuildConfig.SERVER_URL}/m/$code"
    val text = if (meeting) "[$roomName] 회의에 참여하세요\n$url" else "[$roomName] 대화방 초대 링크\n$url"
    val send = android.content.Intent(android.content.Intent.ACTION_SEND)
        .setType("text/plain")
        .putExtra(android.content.Intent.EXTRA_TEXT, text)
    context.startActivity(android.content.Intent.createChooser(send, "초대 링크 보내기"))
}
