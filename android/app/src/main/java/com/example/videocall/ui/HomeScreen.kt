package com.example.videocall.ui

import android.widget.Toast
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Chat
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.GroupAdd
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.PersonAdd
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.example.videocall.auth.Session
import com.example.videocall.chat.ChatRepository
import com.example.videocall.model.Contact
import com.example.videocall.model.Room
import com.example.videocall.signaling.ConnectionState
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HomeScreen(
    session: Session,
    connection: ConnectionState,
    chat: ChatRepository,
    onOpenRoom: (Long) -> Unit,
    onNewGroup: () -> Unit,
    onCallContact: (userId: String, video: Boolean) -> Unit,
    onReconnect: () -> Unit,
    onProfile: () -> Unit,
    /** 알림 설정 안내 (앱이 꺼져 있을 때 전화를 못 받는 경우) */
    notice: String? = null,
    onNotice: (() -> Unit)? = null,
) {
    var tab by rememberSaveable { mutableStateOf(1) }
    var showAdd by remember { mutableStateOf(false) }
    val contacts by chat.contacts.collectAsStateWithLifecycle()
    val rooms by chat.rooms.collectAsStateWithLifecycle()
    val totalUnread = rooms.sumOf { it.unread }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column(Modifier.clickable(onClick = onProfile)) {
                        Text(if (tab == 0) "친구" else "대화")
                        Text("${session.name} @${session.userId}", fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                },
                actions = {
                    IconButton(onClick = onProfile) { Avatar(session.name, 32.dp) }
                },
            )
        },
        bottomBar = {
            NavigationBar {
                NavigationBarItem(
                    selected = tab == 0, onClick = { tab = 0 },
                    icon = { Icon(Icons.Default.Person, null) }, label = { Text("친구") },
                )
                NavigationBarItem(
                    selected = tab == 1, onClick = { tab = 1 },
                    icon = {
                        Box {
                            Icon(Icons.AutoMirrored.Filled.Chat, null)
                            if (totalUnread > 0) Box(Modifier.align(Alignment.TopEnd).padding(start = 14.dp)) { UnreadBadge(totalUnread) }
                        }
                    },
                    label = { Text("대화") },
                )
            }
        },
        floatingActionButton = {
            FloatingActionButton(onClick = { if (tab == 0) showAdd = true else onNewGroup() }) {
                Icon(if (tab == 0) Icons.Default.PersonAdd else Icons.Default.GroupAdd, if (tab == 0) "친구 추가" else "단체방 만들기")
            }
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            when (connection) {
                is ConnectionState.Connected -> Unit
                is ConnectionState.Reconnecting -> StatusBanner("${connection.reason} · 다시 연결하는 중...", onReconnect)
                ConnectionState.Connecting -> StatusBanner("서버에 연결하는 중...", null)
                else -> StatusBanner("서버에 연결되어 있지 않습니다", onReconnect)
            }
            if (notice != null) StatusBanner(notice, onNotice, actionLabel = "설정")
            if (tab == 0) {
                ContactsTab(
                    contacts = contacts,
                    onChat = { id ->
                        scope.launch {
                            runCatching { chat.openDirect(id) }
                                .onSuccess { onOpenRoom(it.id) }
                                .onFailure { Toast.makeText(context, it.message, Toast.LENGTH_SHORT).show() }
                        }
                    },
                    onCall = onCallContact,
                    onRemove = { id -> scope.launch { runCatching { chat.removeContact(id) } } },
                )
            } else {
                RoomsTab(rooms = rooms, onOpen = onOpenRoom)
            }
        }
    }

    if (showAdd) {
        AddContactDialog(
            onDismiss = { showAdd = false },
            onAdd = { id ->
                chat.addContact(id)
                showAdd = false
                Toast.makeText(context, "친구를 추가했습니다", Toast.LENGTH_SHORT).show()
            },
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ContactsTab(
    contacts: List<Contact>,
    onChat: (String) -> Unit,
    onCall: (String, Boolean) -> Unit,
    onRemove: (String) -> Unit,
) {
    var removing by remember { mutableStateOf<Contact?>(null) }
    if (contacts.isEmpty()) {
        EmptyText("+ 버튼으로 친구의 아이디를 추가하세요")
        return
    }
    val online = contacts.count { it.online }
    LazyColumn(Modifier.fillMaxSize()) {
        item {
            Text(
                "친구 ${contacts.size}명 · 접속 중 $online",
                Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                fontSize = 13.sp,
            )
        }
        items(contacts, key = { it.id }) { c ->
            ListItem(
                modifier = Modifier.combinedClickable(onClick = { onChat(c.id) }, onLongClick = { removing = c }),
                leadingContent = { Avatar(c.name, 44.dp, online = c.online) },
                headlineContent = { Text(c.name, fontSize = 17.sp) },
                supportingContent = { Text("@${c.id}" + if (c.online) " · 접속 중" else "", color = MaterialTheme.colorScheme.onSurfaceVariant) },
                trailingContent = {
                    Row {
                        IconButton(onClick = { onCall(c.id, false) }) { Icon(Icons.Default.Call, "음성통화", tint = Green) }
                        IconButton(onClick = { onCall(c.id, true) }) { Icon(Icons.Default.Videocam, "영상통화", tint = Green) }
                    }
                },
            )
            HorizontalDivider()
        }
    }
    removing?.let { c ->
        AlertDialog(
            onDismissRequest = { removing = null },
            title = { Text("친구 삭제") },
            text = { Text("${c.name}(@${c.id})님을 친구 목록에서 삭제할까요?") },
            confirmButton = { TextButton(onClick = { onRemove(c.id); removing = null }) { Text("삭제") } },
            dismissButton = { TextButton(onClick = { removing = null }) { Text("취소") } },
        )
    }
}

@Composable
private fun RoomsTab(rooms: List<Room>, onOpen: (Long) -> Unit) {
    if (rooms.isEmpty()) {
        EmptyText("친구를 눌러 대화를 시작하거나\n+ 버튼으로 단체방을 만드세요")
        return
    }
    LazyColumn(Modifier.fillMaxSize()) {
        items(rooms, key = { it.id }) { r ->
            ListItem(
                modifier = Modifier.clickable { onOpen(r.id) },
                leadingContent = { Avatar(r.name, 48.dp, group = r.isGroup) },
                headlineContent = {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(r.name, fontSize = 17.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                        if (r.isGroup) Text("  ${r.members.size}", color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 14.sp)
                    }
                },
                supportingContent = {
                    val call = r.activeCall
                    if (call != null) {
                        Text("${if (call.video) "영상" else "음성"}통화 중 · ${call.participants.size}명", color = Green)
                    } else {
                        Text(r.lastMessage?.body ?: "", maxLines = 1, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                },
                trailingContent = {
                    Column(horizontalAlignment = Alignment.End) {
                        r.lastMessage?.let { Text(formatListTime(it.createdAt), fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                        Spacer(Modifier.height(4.dp))
                        UnreadBadge(r.unread)
                    }
                },
            )
            HorizontalDivider()
        }
    }
}

@Composable
private fun EmptyText(text: String) {
    Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
        Text(text, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
    }
}

@Composable
private fun AddContactDialog(onDismiss: () -> Unit, onAdd: suspend (String) -> Unit) {
    var id by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("친구 추가") },
        text = {
            Column {
                OutlinedTextField(
                    value = id,
                    onValueChange = { id = it.lowercase().filter { c -> c.isLetterOrDigit() || c == '_' }.take(20); error = null },
                    label = { Text("친구 아이디") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii),
                    modifier = Modifier.fillMaxWidth(),
                )
                error?.let {
                    Spacer(Modifier.height(8.dp))
                    Text(it, color = MaterialTheme.colorScheme.error)
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = id.length >= 4 && !busy,
                onClick = {
                    busy = true
                    scope.launch {
                        try {
                            onAdd(id)
                        } catch (e: Exception) {
                            error = e.message
                        } finally {
                            busy = false
                        }
                    }
                },
            ) { Text("추가") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("취소") } },
    )
}
