package expo.modules.previewer

import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.nio.file.Files
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

private val packageUrl = "http://192.168.12.8:43127/v1/${"a".repeat(64)}/package.zip"

private class FixtureConnection(
  val input: InputStream,
  length: Long,
  var status: Int = 200,
) : HttpURLConnection(URL(packageUrl)) {
  val responseHeaders = mutableMapOf<String, List<String>>(
    "Content-Type" to listOf("application/zip"),
    "Content-Length" to listOf(length.toString()),
  )
  var disconnected = false
  var bodyOpens = 0
  override fun connect() = Unit
  override fun usingProxy() = false
  override fun disconnect() { disconnected = true }
  override fun getResponseCode() = status
  override fun getHeaderFields(): Map<String, List<String>> = responseHeaders
  override fun getInputStream(): InputStream { bodyOpens += 1; return input }
}

private class BlockingInput : InputStream() {
  val reading = CountDownLatch(1)
  val closed = CountDownLatch(1)
  override fun read(): Int {
    reading.countDown()
    check(closed.await(2, TimeUnit.SECONDS)) { "Cancellation did not close the pending input." }
    throw IOException("Sensitive network error: $packageUrl")
  }
  override fun read(bytes: ByteArray, offset: Int, length: Int): Int = read()
  override fun close() { closed.countDown() }
}

private fun expectFailure(code: String, operation: () -> Any?) {
  val error = try { operation(); error("Expected $code") } catch (error: PreviewTransportException) { error }
  check(error.errorCode == "ERR_PREVIEW_$code") { "Unexpected error code: ${error.errorCode}" }
  check(error.message?.contains(packageUrl) == false && error.cause == null)
}

private fun withTransport(
  connection: FixtureConnection,
  nowNanos: () -> Long = System::nanoTime,
  operation: (PreviewTransport, File) -> Unit,
) {
  val directory = Files.createTempDirectory("preview-transport-checks-").toFile()
  val transport = PreviewTransport(directory, { connection }, nowNanos)
  try { operation(transport, directory) } finally {
    transport.destroy()
    directory.deleteRecursively()
  }
}

private fun checkUrlRestrictions() {
  for (host in listOf("10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.255")) {
    check(PreviewTransport.validatePackageUrl(packageUrl.replace("192.168.12.8", host)).host == host)
  }
  for (value in listOf(
    packageUrl.replace("192.168.12.8", "8.8.8.8"),
    packageUrl.replace("192.168.12.8", "127.0.0.1"),
    packageUrl.replace("192.168.12.8", "172.32.0.1"),
    packageUrl.replace("192.168.12.8", "192.168.256.1"),
    packageUrl.replace("192.168.12.8", "192.168.012.8"),
    packageUrl.replace("192.168.12.8", "3232238600"),
    packageUrl.replace("192.168.12.8", "local.example"),
    packageUrl.replace("192.168.12.8", "[::1]"),
    packageUrl.replace("http:", "https:"),
    packageUrl.replace(":43127", ":80"),
    packageUrl.replace(":43127", ":65536"),
    packageUrl.replace(":43127", ":043127"),
    packageUrl.replace("/v1/", "/v1/../v1/"),
    packageUrl.replace("/v1/", "/%761/"),
    packageUrl.replace("package.zip", "other.zip"),
    "$packageUrl?extra=1", "$packageUrl#fragment",
    packageUrl.replace("http://", "http://name:password@"),
  )) expectFailure("INVALID_RESPONSE") { PreviewTransport.validatePackageUrl(value) }
}

private fun checkResponseRestrictions() {
  val mutations: List<(FixtureConnection) -> Unit> = listOf(
    { it.status = 302 },
    { it.status = 401 },
    { it.responseHeaders["Content-Type"] = listOf("text/html") },
    { it.responseHeaders.remove("Content-Length"); Unit },
    { it.responseHeaders["Content-Length"] = listOf("4", "4") },
    { it.responseHeaders["Content-Length"] = listOf("04") },
    { it.responseHeaders["Content-Length"] = listOf("0") },
    { it.responseHeaders["Content-Length"] = listOf((PreviewTransport.MAX_PACKAGE_BYTES + 1).toString()) },
    { it.responseHeaders["Content-Length"] = listOf("99999999999999999999") },
    { it.responseHeaders["Content-Encoding"] = listOf("gzip") },
    { it.responseHeaders["Transfer-Encoding"] = listOf("chunked") },
  )
  for (mutate in mutations) {
    val connection = FixtureConnection(ByteArrayInputStream(byteArrayOf(80, 75, 3, 4)), 4)
    mutate(connection)
    withTransport(connection) { transport, _ ->
      expectFailure("INVALID_RESPONSE") {
        transport.openRequest(transport.createRequest(), packageUrl, PreviewTransport.MAX_PACKAGE_BYTES)
      }
      check(connection.disconnected && connection.bodyOpens == 0)
    }
  }
}

private fun checkStreamingAndFiles() {
  val bytes = ByteArray(PreviewTransport.MAX_CHUNK_BYTES * 2 + 1) { index -> (index % 256).toByte() }
  val connection = FixtureConnection(ByteArrayInputStream(bytes), bytes.size.toLong())
  connection.responseHeaders["Content-Encoding"] = listOf("identity")
  withTransport(connection) { transport, directory ->
    val untouched = File(directory, "existing.zip").apply { writeText("Do not touch.") }
    val identifier = transport.createRequest()
    val response = transport.openRequest(identifier, packageUrl, PreviewTransport.MAX_PACKAGE_BYTES)
    check(response["contentLength"] == bytes.size.toString())
    check(!connection.instanceFollowRedirects && !connection.useCaches)
    check(connection.connectTimeout == 15_000 && connection.readTimeout == 15_000)
    check(connection.getRequestProperty("Cookie") == null && connection.getRequestProperty("Authorization") == null)
    check(connection.getRequestProperty("Accept-Encoding") == "identity")
    val file = transport.createFile()
    val fileIdentifier = file.getValue("identifier")
    check(file.getValue("uri").startsWith("file:///"))
    transport.openFile(fileIdentifier)
    val chunkSizes = mutableListOf<Int>()
    while (true) {
      val encoded = transport.readChunk(identifier) ?: break
      val decoded = Base64.getDecoder().decode(encoded)
      check(decoded.size <= PreviewTransport.MAX_CHUNK_BYTES)
      chunkSizes.add(decoded.size)
      transport.writeChunk(fileIdentifier, encoded)
    }
    check(chunkSizes == listOf(PreviewTransport.MAX_CHUNK_BYTES, PreviewTransport.MAX_CHUNK_BYTES, 1))
    check(connection.disconnected)
    transport.closeFile(fileIdentifier)
    val localFile = File(URI(file.getValue("uri")))
    check(localFile.readBytes().contentEquals(bytes))
    expectFailure("INVALID_RESPONSE") { transport.deleteFile("../existing.zip") }
    expectFailure("FILE") {
      transport.writeChunk(fileIdentifier, Base64.getEncoder().encodeToString(byteArrayOf(1)))
    }
    transport.deleteFile(fileIdentifier)
    transport.deleteFile(fileIdentifier)
    check(!localFile.exists() && untouched.readText() == "Do not touch.")
  }
}

private fun checkLengthFailures() {
  for (declaredLength in listOf(3L, 5L)) {
    val connection = FixtureConnection(ByteArrayInputStream(byteArrayOf(80, 75, 3, 4)), declaredLength)
    withTransport(connection) { transport, _ ->
      val identifier = transport.createRequest()
      transport.openRequest(identifier, packageUrl, PreviewTransport.MAX_PACKAGE_BYTES)
      if (declaredLength == 5L) check(transport.readChunk(identifier) != null)
      expectFailure("INVALID_LENGTH") { transport.readChunk(identifier) }
      check(connection.disconnected)
    }
  }
}

private fun checkPendingReadCancellation() {
  val input = BlockingInput()
  val connection = FixtureConnection(input, 4)
  withTransport(connection) { transport, _ ->
    val identifier = transport.createRequest()
    transport.openRequest(identifier, packageUrl, PreviewTransport.MAX_PACKAGE_BYTES)
    val executor = Executors.newSingleThreadExecutor()
    try {
      val pending = executor.submit<String?> { transport.readChunk(identifier) }
      check(input.reading.await(1, TimeUnit.SECONDS))
      expectFailure("INVALID_RESPONSE") { transport.readChunk(identifier) }
      transport.cancel(identifier)
      val error = try { pending.get(1, TimeUnit.SECONDS); error("Read should have been cancelled.") }
        catch (error: ExecutionException) { error.cause }
      check(error is PreviewTransportException && error.errorCode == "ERR_PREVIEW_CANCELLED")
      check(connection.disconnected && input.closed.count == 0L)
    } finally { executor.shutdownNow() }
  }
}

private fun checkDeadlineAndBackground() {
  var clockNanos = 0L
  val connection = FixtureConnection(ByteArrayInputStream(byteArrayOf(80, 75, 3, 4)), 4)
  withTransport(connection, { clockNanos }) { transport, _ ->
    val identifier = transport.createRequest()
    transport.openRequest(identifier, packageUrl, PreviewTransport.MAX_PACKAGE_BYTES)
    clockNanos = TimeUnit.SECONDS.toNanos(120)
    expectFailure("TIMEOUT") { transport.readChunk(identifier) }
    check(connection.disconnected)
    val file = transport.createFile()
    val cancelledIdentifier = transport.createRequest()
    transport.setForeground(false)
    expectFailure("CANCELLED") { transport.createRequest() }
    transport.setForeground(true)
    expectFailure("CANCELLED") { transport.openRequest(cancelledIdentifier, packageUrl, PreviewTransport.MAX_PACKAGE_BYTES) }
    check(File(URI(file.getValue("uri"))).exists())
    transport.deleteFile(file.getValue("identifier"))
  }
}

private fun checkWriteChunkLimit() {
  val connection = FixtureConnection(ByteArrayInputStream(byteArrayOf(80, 75, 3, 4)), 4)
  withTransport(connection) { transport, _ ->
    val file = transport.createFile()
    transport.openFile(file.getValue("identifier"))
    expectFailure("FILE") {
      transport.writeChunk(file.getValue("identifier"), Base64.getEncoder().encodeToString(ByteArray(PreviewTransport.MAX_CHUNK_BYTES + 1)))
    }
    expectFailure("FILE") { transport.writeChunk(file.getValue("identifier"), "AB==") }
    transport.deleteFile(file.getValue("identifier"))
  }
}

fun main() {
  checkUrlRestrictions()
  checkResponseRestrictions()
  checkStreamingAndFiles()
  checkLengthFailures()
  checkPendingReadCancellation()
  checkDeadlineAndBackground()
  checkWriteChunkLimit()
  println("PreviewTransport: 7 security/streaming check groups passed.")
}
