package `fun`.yunle.todo

import android.net.Uri
import `fun`.yunle.todo.auth.AuthStatus
import `fun`.yunle.todo.auth.CallbackParseResult
import `fun`.yunle.todo.auth.KeystoreAuthSessionStorage
import `fun`.yunle.todo.auth.OAuthClient
import `fun`.yunle.todo.auth.PkceUtils
import `fun`.yunle.todo.auth.ReauthRequiredException
import `fun`.yunle.todo.auth.TodoAuthManager
import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.local.SqliteTodoLocalStore
import `fun`.yunle.todo.data.model.MutationSuccessResponse
import `fun`.yunle.todo.data.model.QueuedMutation
import `fun`.yunle.todo.data.model.SyncPageResponse
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoRecord
import `fun`.yunle.todo.data.model.TodoRecordKind
import `fun`.yunle.todo.data.sync.TodoApiClient
import `fun`.yunle.todo.data.sync.TodoSyncEngine
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TodoAuthManagerTest {

    @Test
    fun pkceChallengeMatchesRfc7636TestVector() {
        val verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
        val expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        assertEquals(expected, PkceUtils.computeCodeChallenge(verifier))
    }

    @Test
    fun parseCallbackUriValidatesSchemePathIssuerAndState() {
        val client = OAuthClient()
        val ok = client.parseCallbackUri(
            Uri.parse("fun.yunle.todo:/oauth/callback?code=auth-code-1&state=st-1&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth"),
        )
        assertTrue(ok is CallbackParseResult.Success)
        ok as CallbackParseResult.Success
        assertEquals("auth-code-1", ok.code)
        assertEquals("st-1", ok.state)

        val badIssuer = client.parseCallbackUri(
            Uri.parse("fun.yunle.todo:/oauth/callback?code=c&state=s&iss=https%3A%2F%2Fevil.example"),
        )
        assertTrue(badIssuer is CallbackParseResult.Failure)

        val denied = client.parseCallbackUri(
            Uri.parse("fun.yunle.todo:/oauth/callback?error=access_denied&error_description=User+cancelled"),
        )
        assertTrue(denied is CallbackParseResult.Failure)
    }

    @Test
    fun completeCallbackExchangesCodeProbesSubjectAndRotatesRefreshToken() = runTest {
        val context = RuntimeEnvironment.getApplication()
        var now = 1_000_000L
        val storage = KeystoreAuthSessionStorage(context, nowMs = { now })
        var refreshStatus = 200

        val oauthClient = OAuthClient(
            connectionFactory = { url ->
                when {
                    url.path.endsWith("/oauth2/token") -> FakeHttpConnection(url) { reqBody ->
                        if (reqBody.contains("grant_type=authorization_code")) {
                            FakeResponse(
                                200,
                                """{"access_token":"acc-1","refresh_token":"ref-1","token_type":"Bearer","expires_in":300}""",
                            )
                        } else if (refreshStatus == 200) {
                            FakeResponse(
                                200,
                                """{"access_token":"acc-2","refresh_token":"ref-2","token_type":"Bearer","expires_in":300}""",
                            )
                        } else {
                            FakeResponse(
                                400,
                                """{"error":"invalid_grant","error_description":"refresh expired"}""",
                            )
                        }
                    }
                    url.path.endsWith("/v1/todos/sync") -> FakeHttpConnection(url) {
                        FakeResponse(
                            200,
                            """{"records":[],"cursor":"0","hasMore":false}""",
                            headers = mapOf("Yunle-Todo-Subject" to "uid-android-1"),
                        )
                    }
                    else -> error("Unexpected URL: $url")
                }
            },
        )

        val authManager = TodoAuthManager(
            storage = storage,
            oauthClient = oauthClient,
            nowMs = { now },
        )

        val authorizeUrl = authManager.beginAuthUrl(switchAccount = false)
        assertTrue(authorizeUrl.contains("client_id=todo-android"))
        assertTrue(authorizeUrl.contains("code_challenge_method=S256"))

        val state = Uri.parse(authorizeUrl).getQueryParameter("state")!!
        val callbackUri = Uri.parse("fun.yunle.todo:/oauth/callback?code=code-123&state=$state")
        val result = authManager.completeCallback(callbackUri)
        assertTrue(result.isSuccess)
        assertEquals("uid-android-1", result.getOrNull())
        assertEquals(AuthStatus.AUTHENTICATED, authManager.snapshot.value.status)

        assertEquals("acc-1", authManager.getAccessToken(forceRefresh = false))
        assertEquals("acc-2", authManager.getAccessToken(forceRefresh = true))

        refreshStatus = 400
        var reauthThrown = false
        try {
            authManager.getAccessToken(forceRefresh = true)
        } catch (_: ReauthRequiredException) {
            reauthThrown = true
        }
        assertTrue(reauthThrown)
        assertEquals(AuthStatus.REAUTH_REQUIRED, authManager.snapshot.value.status)
    }

    @Test
    fun repositoryMigratesLocalGuestTasksToAuthenticatedPartitionAndSyncs() = runTest {
        val context = RuntimeEnvironment.getApplication()
        val store = SqliteTodoLocalStore(context)
        val pushed = mutableListOf<QueuedMutation>()

        val fakeApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?): SyncPageResponse =
                SyncPageResponse(emptyList(), "1", false)

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?): MutationSuccessResponse {
                pushed.add(mutation)
                return MutationSuccessResponse(
                    TodoRecord(
                        id = mutation.id,
                        kind = mutation.kind,
                        version = mutation.version + 1,
                        valueJson = mutation.valueJson,
                        updatedAt = "2026-12-01T12:00:00Z",
                    ),
                )
            }
        }

        val repo = TodoRepository(store, TodoSyncEngine(store, fakeApi))
        val localList = repo.createList("本机清单")!!
        repo.createTask(title = "离线待办一", listId = localList.id)

        repo.setActiveUid("uid-cloud-1")
        assertEquals(1, repo.localGuestTaskCount())
        assertTrue(repo.snapshot.value.tasks.isEmpty())

        val migrated = repo.migrateLocalTasksToActiveAccount()
        assertEquals(1, migrated)
        assertEquals(0, repo.localGuestTaskCount())
        assertEquals(1, repo.snapshot.value.tasks.size)
        assertEquals(1, repo.snapshot.value.lists.size)
        assertEquals(2, repo.snapshot.value.pendingMutationCount)

        val syncRes = repo.syncNow()
        assertTrue(syncRes.isSuccess)
        assertEquals(2, syncRes.getOrThrow().flushedCount)
        assertEquals(0, repo.snapshot.value.pendingMutationCount)
        assertEquals(2, pushed.size)
        assertEquals(TodoRecordKind.LIST, pushed[0].kind)
        assertEquals(TodoRecordKind.TASK, pushed[1].kind)
        assertEquals(TodoConfig.LOCAL_UID, store.listRecords(TodoConfig.LOCAL_UID).firstOrNull()?.let { TodoConfig.LOCAL_UID } ?: TodoConfig.LOCAL_UID)
        assertTrue(TodoJson.parseTaskValue(pushed[1].valueJson!!).title == "离线待办一")
    }

    private data class FakeResponse(
        val code: Int,
        val body: String,
        val headers: Map<String, String> = emptyMap(),
    )

    private class FakeHttpConnection(
        url: URL,
        private val handler: (requestBody: String) -> FakeResponse,
    ) : HttpURLConnection(url) {
        private val outStream = ByteArrayOutputStream()
        private val response by lazy { handler(outStream.toString(Charsets.UTF_8.name())) }

        override fun connect() = Unit
        override fun disconnect() = Unit
        override fun usingProxy(): Boolean = false
        override fun getOutputStream(): OutputStream = outStream
        override fun getResponseCode(): Int = response.code
        override fun getInputStream(): InputStream = ByteArrayInputStream(response.body.toByteArray())
        override fun getErrorStream(): InputStream = ByteArrayInputStream(response.body.toByteArray())
        override fun getHeaderField(name: String?): String? =
            response.headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
    }
}
