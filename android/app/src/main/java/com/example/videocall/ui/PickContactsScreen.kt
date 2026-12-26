package com.example.videocall.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.example.videocall.model.Contact
import kotlinx.coroutines.launch

/** 친구 여러 명 고르기 (단체방 만들기 / 초대) */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PickContactsScreen(
    title: String,
    contacts: List<Contact>,
    exclude: Set<String>,
    askName: Boolean,
    confirmLabel: String,
    onCancel: () -> Unit,
    onConfirm: suspend (ids: List<String>, name: String) -> Unit,
) {
    val selected = remember { mutableStateListOf<String>() }
    var name by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val candidates = contacts.filter { it.id !in exclude }

    Scaffold(
        topBar = {
            TopAppBar(
                navigationIcon = { IconButton(onClick = onCancel) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "뒤로") } },
                title = { Text(if (selected.isEmpty()) title else "$title (${selected.size})") },
                actions = {
                    if (busy) {
                        CircularProgressIndicator(Modifier.padding(12.dp))
                    } else {
                        TextButton(
                            enabled = selected.isNotEmpty(),
                            onClick = {
                                busy = true
                                error = null
                                scope.launch {
                                    try {
                                        onConfirm(selected.toList(), name)
                                    } catch (e: Exception) {
                                        error = e.message
                                    } finally {
                                        busy = false
                                    }
                                }
                            },
                        ) { Text(confirmLabel) }
                    }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            if (askName) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it.take(40) },
                    label = { Text("방 이름 (선택)") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth().padding(16.dp),
                )
            }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 16.dp)) }
            if (candidates.isEmpty()) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text("선택할 수 있는 친구가 없습니다. 먼저 친구를 추가하세요", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            } else {
                LazyColumn {
                    items(candidates, key = { it.id }) { c ->
                        val checked = c.id in selected
                        ListItem(
                            modifier = Modifier.clickable { if (checked) selected.remove(c.id) else selected.add(c.id) },
                            leadingContent = { Avatar(c.displayName, 40.dp, online = c.online) },
                            headlineContent = { Text(c.displayName) },
                            supportingContent = { Text("@${c.id}") },
                            trailingContent = {
                                Checkbox(checked = checked, onCheckedChange = { if (it) selected.add(c.id) else selected.remove(c.id) })
                            },
                        )
                        HorizontalDivider()
                    }
                }
            }
        }
    }
}
