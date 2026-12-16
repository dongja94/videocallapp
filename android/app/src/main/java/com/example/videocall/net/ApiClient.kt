package com.example.videocall.net

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

class ApiException(message: String, val code: String? = null, val status: Int = 0) : Exception(message)

/** REST API 호출 (Authorization: Bearer <token>) */
class ApiClient(private val baseUrl: String, private val token: () -> String?) {
    private val http = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    suspend fun get(path: String): JSONObject = call("GET", path, null)
    suspend fun post(path: String, body: JSONObject = JSONObject()): JSONObject = call("POST", path, body)
    suspend fun delete(path: String): JSONObject = call("DELETE", path, null)

    private suspend fun call(method: String, path: String, body: JSONObject?): JSONObject = withContext(Dispatchers.IO) {
        val builder = Request.Builder().url(baseUrl + path)
        token()?.let { builder.header("Authorization", "Bearer $it") }
        when (method) {
            "GET" -> builder.get()
            "DELETE" -> builder.delete()
            else -> builder.post((body ?: JSONObject()).toString().toRequestBody(JSON))
        }
        try {
            http.newCall(builder.build()).execute().use { res ->
                val json = runCatching { JSONObject(res.body?.string().orEmpty()) }.getOrDefault(JSONObject())
                if (!res.isSuccessful) {
                    throw ApiException(
                        json.optString("message").ifEmpty { "요청 실패 (${res.code})" },
                        json.optString("error").ifEmpty { null },
                        res.code,
                    )
                }
                json
            }
        } catch (e: IOException) {
            throw ApiException("서버에 연결할 수 없습니다. 네트워크를 확인하세요")
        }
    }

    companion object {
        private val JSON = "application/json; charset=utf-8".toMediaType()
    }
}
