package io.github.xbghc.lectern;

import android.app.Activity;
import android.content.ContentValues;
import android.content.Context;
import android.net.ConnectivityManager;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Rect;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.LocaleList;
import android.os.Looper;
import android.provider.MediaStore;
import android.speech.tts.TextToSpeech;
import android.util.Base64;
import android.view.PixelCopy;
import android.view.textclassifier.TextClassificationManager;
import android.view.textclassifier.TextClassifier;
import android.view.textclassifier.TextSelection;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.Toast;

import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Enumeration;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * 注入到网页 `window.Native` 上的桥。方法一一对应 src/app/native.ts 里的 NativeBridge。
 *
 * 最重要的是 HTTP 代发：MiniMax 的端点没有 CORS 头，WebView 里的页面直接 fetch 会被拦。
 * 这里在线程池里用 HttpURLConnection 发请求，把响应**分块**推回网页
 * （`__fsHttp.head / chunk / end / error`），流式翻译的逐字段显示就靠这个。
 * 字节用 base64 传：一块的边界可能落在多字节字符中间，按文本传会出乱码。
 */
public class NativeBridge {

    /** 抓网页时报的 UA。宿主一律按手机 Chrome 报，网页自己带了就用网页的。 */
    private static final String USER_AGENT =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) "
                    + "Chrome/124.0.0.0 Mobile Safari/537.36";
    private static final int MAX_REDIRECTS = 6;
    private static final int CHUNK = 16 * 1024;

    /** 一本书、一个条目最多这么大。防的是畸形或超大的文件，不是产品限制。 */
    private static final long MAX_EPUB_BYTES = 200L * 1024 * 1024;
    private static final long MAX_ENTRY_BYTES = 16L * 1024 * 1024;
    private static final int MAX_EPUB_ENTRIES = 5000;

    /** 升级包下在 cacheDir/update/ 下，交给安装器时走 FileProvider（见 res/xml/file_paths.xml）。 */
    private static final String UPDATE_DIR = "update";
    private static final String UPDATE_APK = "update.apk";
    /** 每下这么多字节往页面报一次进度。报太密的话那点进度数字还不够 evaluateJavascript 的开销。 */
    private static final long PROGRESS_STEP = 256 * 1024;

    private final MainActivity activity;
    private final WebView web;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private final Map<String, HttpCall> live = new ConcurrentHashMap<>();
    /** 打开着的 EPUB，按页面给的句柄索引。 */
    private final Map<String, OpenBook> books = new ConcurrentHashMap<>();
    /** 升级包正在下。下载和「看看下好了没有」「拿去装」都得让着它。 */
    private final AtomicBoolean updateBusy = new AtomicBoolean();
    /** 页面武装的那个版本，见 updateArm。 */
    private volatile String armedUpdate;
    private TextRecognizer recognizer;
    private volatile boolean closed;

    /**
     * 系统栏 / 刘海压在 WebView 上的那几条边，"上,右,下,左"，单位 CSS px。
     * @JavascriptInterface 的方法跑在 WebView 自己的绑定线程上，在那里碰视图是不行的，
     * 所以由 MainActivity 在主线程量好塞进来，这里只存一份现成的。
     */
    private volatile String insets = "0,0,0,0,0,0";

    private TextToSpeech tts;
    private boolean ttsReady;
    private String pendingSpeech;
    private String pendingLang = "en-US";
    private float pendingRate = 1f;

    NativeBridge(MainActivity activity, WebView web) {
        this.activity = activity;
        this.web = web;
        // 预热系统内置的智能选词服务（DefaultTextClassifierService），确保首次点词时已绑定就绪。
        pool.execute(() -> {
            try {
                TextClassificationManager tcm = activity.getSystemService(TextClassificationManager.class);
                if (tcm != null) {
                    LocaleList locales = LocaleList.forLanguageTags("zh-CN,zh-Hant");
                    TextClassifier tc = tcm.getTextClassifier();
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                        tc.suggestSelection(new TextSelection.Request.Builder("测试分词", 0, 1)
                                .setDefaultLocales(locales).build());
                    } else {
                        tc.suggestSelection("测试分词", 0, 1, locales);
                    }
                }
            } catch (Exception ignored) {
            }
        });
    }

    /**
     * 调用安卓系统内置的 TextClassifier（智能选词引擎）分析点击处的汉字是否与相邻字连成词，
     * 返回 UTF-16 起止下标 "start,end"；超时或异常时退回单字范围。
     */
    @JavascriptInterface
    public String suggestWord(String text, int start, int end) {
        if (closed || text == null || start < 0 || end <= start || end > text.length()) {
            return start + "," + end;
        }
        try {
            return pool.submit(() -> {
                TextClassificationManager tcm = activity.getSystemService(TextClassificationManager.class);
                if (tcm == null) return start + "," + end;
                TextClassifier tc = tcm.getTextClassifier();
                LocaleList locales = LocaleList.forLanguageTags("zh-CN,zh-Hant,en");
                TextSelection sel;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    TextSelection.Request req = new TextSelection.Request.Builder(text, start, end)
                            .setDefaultLocales(locales)
                            .build();
                    sel = tc.suggestSelection(req);
                } else {
                    sel = tc.suggestSelection(text, start, end, locales);
                }
                int s = sel.getSelectionStartIndex();
                int e = sel.getSelectionEndIndex();
                if (s >= 0 && e > s && s <= start && e >= end && e <= text.length()) {
                    return s + "," + e;
                }
                return start + "," + end;
            }).get(100, TimeUnit.MILLISECONDS);
        } catch (Exception ignored) {
            return start + "," + end;
        }
    }

    /* ==================== 截图翻译 ==================== */

    @JavascriptInterface
    public void captureStart(String id) {
        if (closed) return;
        activity.runOnUiThread(() -> {
            if (closed || activity.isFinishing() || activity.isDestroyed()) return;
            Bitmap bitmap = null;
            try {
                int[] at = new int[2];
                web.getLocationInWindow(at);
                int w = web.getWidth(), h = web.getHeight();
                if (w <= 0 || h <= 0) throw new IllegalStateException("The reader has no content available to capture");
                bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
                final Bitmap frame = bitmap;
                // 硬件加速下 View.draw 不可靠；PixelCopy 拿窗口 surface 上真正显示的像素。
                PixelCopy.request(activity.getWindow(), new Rect(at[0], at[1], at[0] + w, at[1] + h), frame, result -> {
                    if (result != PixelCopy.SUCCESS) {
                        frame.recycle();
                        imageError("__fsCapture", id, "Screenshot failed: PixelCopy " + result);
                        return;
                    }
                    try {
                        pool.execute(() -> {
                            try (ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                                if (!frame.compress(Bitmap.CompressFormat.PNG, 100, out)) {
                                    throw new IllegalStateException("Could not encode the screenshot as PNG");
                                }
                                String b64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
                                // 一次几 MB 的 evaluateJavascript 对这个一次性动作可以接受；
                                // README 反对的是 APK 按小块推几百次，还得在网页重新拼接的做法。
                                js("window.__fsCapture&&window.__fsCapture.done(" + JSONObject.quote(id) + ","
                                        + JSONObject.quote("data:image/png;base64," + b64) + ")");
                            } catch (Exception e) {
                                imageError("__fsCapture", id, "Screenshot failed: " + e.getMessage());
                            } finally {
                                frame.recycle();
                            }
                        });
                    } catch (Exception e) {
                        frame.recycle();
                        imageError("__fsCapture", id, "Screenshot failed: " + e.getMessage());
                    }
                }, new Handler(Looper.getMainLooper()));
            } catch (Exception e) {
                if (bitmap != null) bitmap.recycle();
                imageError("__fsCapture", id, "Screenshot failed: " + e.getMessage());
            }
        });
    }

    /** 绑定线程、识别线程与 shutdown 共用同一把锁，避免重复建模型或关掉后重新创建。 */
    @JavascriptInterface
    public synchronized void ocrWarm() {
        if (closed) throw new IllegalStateException("Text recognizer is closed");
        // 中文识别器同时支持拉丁字母；简繁体古文与英文共用离线识别入口。
        if (recognizer == null) recognizer = TextRecognition.getClient(new ChineseTextRecognizerOptions.Builder().build());
    }

    @JavascriptInterface
    public void ocrStart(String id, String pngBase64) {
        try {
            pool.execute(() -> {
                Bitmap bitmap = null;
                try {
                    byte[] bytes = Base64.decode(pngBase64, Base64.DEFAULT);
                    bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                    if (bitmap == null) throw new IllegalArgumentException("Could not decode the image for text recognition");
                    final Bitmap frame = bitmap;
                    InputImage image = InputImage.fromBitmap(frame, 0);
                    synchronized (this) {
                        ocrWarm();
                        // 完成回调不用 Activity 作用域或线程池：退出时也必须执行，才能释放位图。
                        recognizer.process(image).addOnCompleteListener(Runnable::run, task -> {
                            try {
                                if (!task.isSuccessful()) {
                                    Exception error = task.getException();
                                    imageError("__fsOcr", id, error == null ? "Text recognition was canceled" : "Text recognition failed: " + error.getMessage());
                                    return;
                                }
                                JSONArray lines = new JSONArray();
                                boolean first = true;
                                // 保留 ML Kit 的 block 阅读顺序；按坐标全局排序会把多列的行穿插在一起。
                                for (Text.TextBlock block : task.getResult().getTextBlocks()) {
                                    if (!first) lines.put(new JSONObject().put("text", ""));
                                    first = false;
                                    for (Text.Line line : block.getLines()) {
                                        JSONObject value = new JSONObject().put("text", line.getText());
                                        Float confidence = line.getConfidence();
                                        // ML Kit 是 0–1，前端与 Tesseract 共用 0–100 的置信度口径。
                                        if (confidence != null) value.put("confidence", confidence.doubleValue() * 100);
                                        lines.put(value);
                                    }
                                }
                                js("window.__fsOcr&&window.__fsOcr.done(" + JSONObject.quote(id) + ","
                                        + JSONObject.quote(lines.toString()) + ")");
                            } catch (Exception e) {
                                imageError("__fsOcr", id, "Text recognition failed: " + e.getMessage());
                            } finally {
                                frame.recycle();
                            }
                        });
                    }
                    bitmap = null; // 异步识别还要读它，由完成回调回收。
                } catch (Exception e) {
                    imageError("__fsOcr", id, "Text recognition failed: " + e.getMessage());
                } finally {
                    if (bitmap != null) bitmap.recycle();
                }
            });
        } catch (Exception e) {
            imageError("__fsOcr", id, "Text recognition failed: " + e.getMessage());
        }
    }

    private void imageError(String callback, String id, String message) {
        js("window." + callback + "&&window." + callback + ".error("
                + JSONObject.quote(id) + "," + JSONObject.quote(message) + ")");
    }

    /* ==================== HTTP ==================== */

    /**
     * 一次在途 HTTP 请求的状态槽，挂在 live[id] 上。
     * 发起时同步入表、结束或取消时移除：这样既兜住「刚调 httpStart 就立刻 httpAbort」的竞态，
     * 也保证「请求早已结束、页面收尾时再调 httpAbort」不会往任何集合里残留死 id。
     */
    private static final class HttpCall {
        volatile boolean aborted;
        volatile HttpURLConnection conn;

        void attach(HttpURLConnection next) {
            this.conn = next;
            if (aborted && next != null) next.disconnect();
        }
    }

    @JavascriptInterface
    public void httpStart(String id, String url, String method, String headersJson, String body) {
        startHttp(id, url, method, headersJson, body, true);
    }

    @JavascriptInterface
    public void httpStartNoRedirect(String id, String url, String method, String headersJson, String body) {
        startHttp(id, url, method, headersJson, body, false);
    }

    private void startHttp(String id, String url, String method, String headersJson, String body, boolean followRedirects) {
        if (closed || id == null) return;
        HttpCall call = new HttpCall();
        live.put(id, call);
        try {
            pool.execute(() -> run(id, call, url, method, headersJson, body, followRedirects));
        } catch (Exception e) {
            live.remove(id, call);
        }
    }

    @JavascriptInterface
    public void httpAbort(String id) {
        if (id == null) return;
        HttpCall call = live.remove(id);
        if (call == null) return;
        call.aborted = true;
        HttpURLConnection c = call.conn;
        if (c != null) {
            try {
                pool.execute(c::disconnect);
            } catch (Exception ignored) {
                /* shutdown 阶段由 shutdown() 自己断开连接 */
            }
        }
    }

    private void run(String id, HttpCall call, String url, String method, String headersJson, String body, boolean followRedirects) {
        HttpURLConnection c = null;
        try {
            if (call.aborted) return;
            URL target = new URL(url);
            JSONObject headers = headersJson == null ? new JSONObject() : new JSONObject(headersJson);
            int status;
            String statusText;
            for (int hop = 0; ; hop++) {
                if (call.aborted) return;
                String protocol = target.getProtocol();
                if (!"https".equals(protocol) && !"http".equals(protocol)) {
                    error(id, "Only HTTP(S) URLs are supported");
                    return;
                }
                c = (HttpURLConnection) target.openConnection();
                // 自己跟重定向：HttpURLConnection 不跟 http↔https 之间的跳转
                c.setInstanceFollowRedirects(false);
                c.setConnectTimeout(20_000);
                c.setReadTimeout(120_000);
                c.setRequestMethod(method);
                c.setRequestProperty("User-Agent", USER_AGENT);
                for (Iterator<String> it = headers.keys(); it.hasNext(); ) {
                    String k = it.next();
                    c.setRequestProperty(k, headers.getString(k));
                }
                call.attach(c);
                if (call.aborted) return;
                if (body != null && !body.isEmpty()) {
                    c.setDoOutput(true);
                    try (OutputStream os = c.getOutputStream()) {
                        os.write(body.getBytes(StandardCharsets.UTF_8));
                    }
                }
                status = c.getResponseCode();
                statusText = c.getResponseMessage();
                boolean redirect = status == 301 || status == 302 || status == 303 || status == 307 || status == 308;
                if (redirect && !followRedirects) {
                    error(id, "The model URL redirects. Enter the final HTTPS URL in Settings.");
                    return;
                }
                String location = c.getHeaderField("Location");
                if (!redirect || location == null || hop >= MAX_REDIRECTS) break;
                target = new URL(target, location);
                c.disconnect();
                c = null;
                call.attach(null);
                // 303 以及 301/302 对 POST 的惯例：改成 GET
                if (status == 303 || ((status == 301 || status == 302) && !"GET".equals(method))) {
                    method = "GET";
                    body = null;
                }
            }
            if (call.aborted) return;

            JSONObject out = new JSONObject();
            for (Map.Entry<String, List<String>> e : c.getHeaderFields().entrySet()) {
                if (e.getKey() == null || e.getValue() == null) continue; // 状态行
                String key = e.getKey().toLowerCase(Locale.ROOT);
                String joined = String.join(", ", e.getValue());
                out.put(key, out.has(key) ? out.getString(key) + ", " + joined : joined);
            }
            // 网页那边要按最终地址补全相对链接
            out.put("x-fs-final-url", c.getURL().toString());
            js("window.__fsHttp&&window.__fsHttp.head(" + JSONObject.quote(id) + "," + status + ","
                    + JSONObject.quote(statusText == null ? "" : statusText) + "," + JSONObject.quote(out.toString()) + ")");

            boolean streaming = isStreamingResponse(c, status, followRedirects);
            try (InputStream in = openBodyStream(c, status)) {
                if (in != null) {
                    byte[] buf = new byte[CHUNK];
                    int n;
                    while ((n = readChunk(in, buf, streaming, call)) > 0) {
                        if (call.aborted) break;
                        js("window.__fsHttp&&window.__fsHttp.chunk(" + JSONObject.quote(id) + ","
                                + JSONObject.quote(Base64.encodeToString(buf, 0, n, Base64.NO_WRAP)) + ")");
                    }
                }
            }
            if (!call.aborted) js("window.__fsHttp&&window.__fsHttp.end(" + JSONObject.quote(id) + ")");
        } catch (Exception e) {
            if (!call.aborted) error(id, e.getClass().getSimpleName() + ": " + e.getMessage());
        } finally {
            live.remove(id, call);
            call.conn = null;
            if (c != null) c.disconnect();
        }
    }

    /**
     * 4xx/5xx 优先读 getErrorStream()；为空时尝试 getInputStream() 兜底，
     * 并吞掉标准 HttpURLConnection 对无正文错误响应抛的 IOException，避免把合法的空 404 变成网络错误。
     */
    private static InputStream openBodyStream(HttpURLConnection c, int status) throws IOException {
        if (status >= 400) {
            InputStream err = c.getErrorStream();
            if (err != null) return err;
            try {
                return c.getInputStream();
            } catch (IOException ignored) {
                return null;
            }
        }
        return c.getInputStream();
    }

    /**
     * SSE 流式响应必须读到多少就立刻往页面推（首字延迟敏感）；
     * 普通网页 HTML、图片、JSON 则在缓冲区里攒满一块再跨线程调 evaluateJavascript，
     * 避免 GZIPInputStream 每次只吐几百字节导致一篇网页触发几百次主线程桥接。
     */
    private static boolean isStreamingResponse(HttpURLConnection c, int status, boolean followRedirects) {
        if (status < 200 || status >= 300) return false;
        String ct = c.getContentType();
        String lower = ct == null ? "" : ct.toLowerCase(Locale.ROOT);
        if (lower.contains("event-stream") || lower.contains("x-ndjson")) return true;
        // 兼容未规范标注 text/event-stream 的模型网关（模型请求一律走 !followRedirects，非流式返回 application/json）
        return !followRedirects && !lower.contains("application/json");
    }

    private static int readChunk(InputStream in, byte[] buf, boolean streaming, HttpCall call) throws IOException {
        if (streaming) return in.read(buf);
        int total = 0;
        while (total < buf.length) {
            if (call != null && call.aborted) return total;
            int n = in.read(buf, total, buf.length - total);
            if (n < 0) break;
            total += n;
        }
        return total == 0 ? -1 : total;
    }

    private void error(String id, String message) {
        js("window.__fsHttp&&window.__fsHttp.error(" + JSONObject.quote(id) + "," + JSONObject.quote(message) + ")");
    }

    /** evaluateJavascript 只能在主线程调，且销毁之后绝不能再碰 WebView。 */
    private void js(String script) {
        if (closed) return;
        activity.runOnUiThread(() -> {
            if (!closed && !activity.isDestroyed()) web.evaluateJavascript(script, null);
        });
    }

    /* ==================== 电子书 ==================== */

    /*
     * EPUB 就是一个 zip。解压放在这边而不是网页里：java.util.zip 本来就在平台上，
     * 不必为此在网页那边再添一个解压依赖；而且 ZipFile 是随机存取的——一本书三五百个条目，
     * 页面按自己需要的顺序一个个取就行，不必先把整包读进 WebView 的内存。
     *
     * 字节和 HTTP 那条桥一样按 16KB 一块 base64 推回去：一块的边界可能落在多字节字符中间，
     * 按文本传会出乱码。
     */

    private static final class OpenBook {
        final ZipFile zip;
        final File file;

        OpenBook(ZipFile zip, File file) {
            this.zip = zip;
            this.file = file;
        }
    }

    private File booksDir() {
        return new File(activity.getCacheDir(), "epub");
    }

    @JavascriptInterface
    public void epubPick(String id) {
        if (closed) return;
        activity.pickEpub(id);
    }

    /** 由 MainActivity 在用户选完（或取消）之后调过来。 */
    void epubPicked(String id, String uri, String name) {
        js("window.__fsEpub&&window.__fsEpub.picked(" + JSONObject.quote(id) + ","
                + JSONObject.quote(uri == null ? "" : uri) + "," + JSONObject.quote(name == null ? "" : name) + ")");
    }

    @JavascriptInterface
    public void epubOpen(String id, String uri) {
        if (closed) return;
        try {
            pool.execute(() -> openBook(id, uri));
        } catch (Exception ignored) {
            /* 正在销毁 */
        }
    }

    private void openBook(String id, String uri) {
        File dir = booksDir();
        if (books.isEmpty()) cleanStaleBooks(dir);
        File copy = new File(dir, id + ".epub");
        try {
            // content:// 的流只能顺序读一遍，ZipFile 要的是随机存取，所以先原样拷进缓存目录，
            // 顺手把 SHA-256 算出来——它就是这本书的 id，同一个文件导第二次不会重来一遍。
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long total = 0;
            try (InputStream in = activity.getContentResolver().openInputStream(Uri.parse(uri));
                 OutputStream out = new FileOutputStream(copy)) {
                if (in == null) throw new IllegalStateException("Could not open this file");
                byte[] buf = new byte[CHUNK];
                int n;
                while ((n = in.read(buf)) > 0) {
                    total += n;
                    if (total > MAX_EPUB_BYTES) throw new IllegalStateException("This file exceeds the size limit");
                    digest.update(buf, 0, n);
                    out.write(buf, 0, n);
                }
            }
            ZipFile zip = new ZipFile(copy);
            JSONArray names = new JSONArray();
            for (Enumeration<? extends ZipEntry> it = zip.entries(); it.hasMoreElements(); ) {
                ZipEntry entry = it.nextElement();
                if (entry.isDirectory()) continue;
                if (names.length() >= MAX_EPUB_ENTRIES) break;
                names.put(entry.getName());
            }
            closeBook(id); // 同一个句柄重来一次时先收拾干净
            if (closed) {
                zip.close();
                //noinspection ResultOfMethodCallIgnored
                copy.delete();
                return;
            }
            books.put(id, new OpenBook(zip, copy));
            StringBuilder hex = new StringBuilder();
            for (byte b : digest.digest()) hex.append(String.format(Locale.ROOT, "%02x", b));
            js("window.__fsEpub&&window.__fsEpub.opened(" + JSONObject.quote(id) + ","
                    + JSONObject.quote(hex.toString()) + "," + JSONObject.quote(names.toString()) + ")");
        } catch (Exception e) {
            copy.delete();
            epubError(id, "Could not open this book: " + e.getMessage());
        }
    }

    @JavascriptInterface
    public void epubEntry(String id, String handle, String name) {
        if (closed) return;
        try {
            pool.execute(() -> {
                OpenBook book = books.get(handle);
                try {
                    if (book == null) throw new IllegalStateException("This book is closed");
                    ZipEntry entry = book.zip.getEntry(name);
                    if (entry == null) throw new IllegalStateException("Missing from book: " + name);
                    long read = 0;
                    try (InputStream in = book.zip.getInputStream(entry)) {
                        byte[] buf = new byte[CHUNK];
                        int n;
                        while ((n = readChunk(in, buf, false, null)) > 0) {
                            if (closed) return;
                            read += n;
                            // 压缩包声称的大小不可信，边读边数
                            if (read > MAX_ENTRY_BYTES) throw new IllegalStateException("Entry exceeds the size limit: " + name);
                            js("window.__fsEpub&&window.__fsEpub.chunk(" + JSONObject.quote(id) + ","
                                    + JSONObject.quote(Base64.encodeToString(buf, 0, n, Base64.NO_WRAP)) + ")");
                        }
                    }
                    js("window.__fsEpub&&window.__fsEpub.end(" + JSONObject.quote(id) + ")");
                } catch (Exception e) {
                    epubError(id, "Read failed: " + e.getMessage());
                }
            });
        } catch (Exception ignored) {
            /* 正在销毁 */
        }
    }

    @JavascriptInterface
    public void epubClose(String handle) {
        try {
            pool.execute(() -> closeBook(handle));
        } catch (Exception e) {
            closeBook(handle);
        }
    }

    /** 关掉句柄，连缓存目录里那份拷贝一起删掉：正文和图片这时已经进了页面的库。 */
    private void closeBook(String handle) {
        OpenBook book = books.remove(handle);
        if (book == null) return;
        try {
            book.zip.close();
        } catch (Exception ignored) {
            /* 关不上也还是要把文件删掉 */
        }
        book.file.delete();
    }

    /** 清理上次导入途中崩溃遗留的超过一小时的临时拷贝。 */
    private static void cleanStaleBooks(File dir) {
        File[] files = dir.listFiles();
        if (files == null) return;
        long cutoff = System.currentTimeMillis() - 3_600_000L;
        for (File f : files) {
            if (f.isFile() && f.lastModified() < cutoff) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    private static String safeFileName(String name) {
        String clean = name == null ? "" : new File(name).getName().trim();
        return clean.isEmpty() ? "export.json" : clean;
    }

    private void epubError(String id, String message) {
        js("window.__fsEpub&&window.__fsEpub.error(" + JSONObject.quote(id) + "," + JSONObject.quote(message) + ")");
    }

    /* ==================== 文件 ==================== */

    /** 写进系统「下载」目录。Android 10 起走 MediaStore，不需要任何权限。 */
    @JavascriptInterface
    public String saveFile(String name, String mime, String text) {
        String safeName = safeFileName(name);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues v = new ContentValues();
                v.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                v.put(MediaStore.Downloads.MIME_TYPE, mime);
                v.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Lectern");
                v.put(MediaStore.Downloads.IS_PENDING, 1);
                Uri uri = activity.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                if (uri == null) throw new IllegalStateException("MediaStore rejected the write");
                try {
                    try (OutputStream os = activity.getContentResolver().openOutputStream(uri)) {
                        if (os == null) throw new IllegalStateException("Could not open the output stream");
                        os.write(text.getBytes(StandardCharsets.UTF_8));
                    }
                    ContentValues ready = new ContentValues();
                    ready.put(MediaStore.Downloads.IS_PENDING, 0);
                    activity.getContentResolver().update(uri, ready, null, null);
                } catch (Exception e) {
                    try {
                        activity.getContentResolver().delete(uri, null, null);
                    } catch (Exception ignored) {
                        /* 删除半截记录失败时不掩盖原始错误 */
                    }
                    throw e;
                }
                String msg = activity.getString(R.string.saved_to, safeName);
                toast(msg);
                return msg;
            }
            File dir = activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (dir == null) dir = activity.getFilesDir();
            File f = new File(dir, safeName);
            try (FileOutputStream os = new FileOutputStream(f)) {
                os.write(text.getBytes(StandardCharsets.UTF_8));
            }
            String msg = activity.getString(R.string.saved_to_app_dir, f.getAbsolutePath());
            toast(msg);
            return msg;
        } catch (Exception e) {
            String msg = activity.getString(R.string.save_failed, e.getMessage());
            toast(msg);
            return msg;
        }
    }

    /** 走系统分享面板：发到电脑、存进网盘、发给自己的聊天窗口都从这里走。 */
    @JavascriptInterface
    public void shareFile(String name, String mime, String text) {
        if (closed) return;
        String safeName = safeFileName(name);
        try {
            File dir = new File(activity.getCacheDir(), "share");
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
            File f = new File(dir, safeName);
            try (FileOutputStream os = new FileOutputStream(f)) {
                os.write(text.getBytes(StandardCharsets.UTF_8));
            }
            Uri uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".files", f);
            Intent send = new Intent(Intent.ACTION_SEND)
                    .setType(mime)
                    .putExtra(Intent.EXTRA_STREAM, uri)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            activity.runOnUiThread(() -> {
                if (!closed && !activity.isFinishing() && !activity.isDestroyed()) {
                    activity.startActivity(Intent.createChooser(send, activity.getString(R.string.share_title)));
                }
            });
        } catch (Exception e) {
            toast(activity.getString(R.string.save_failed, e.getMessage()));
        }
    }

    /* ==================== 自动更新 ==================== */

    /**
     * 这个安装是不是 debug 签名的。buildConfig 关着（build.gradle.kts），没有 BuildConfig.DEBUG，
     * 看 manifest 里那个由构建类型翻出来的 debuggable 标志。
     *
     * 网页据此把「下载并安装」换成一句说明：debug 包和正式签名的发布版签名不一致，
     * 覆盖安装会被系统直接拒掉，而它给的只有一句没头没尾的「应用未安装」。
     */
    @JavascriptInterface
    public boolean isDebugBuild() {
        return (activity.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    /**
     * 下载升级包。APK 的字节**不**走 HTTP 代发那条路：一个几兆的包按 16KB 一块 base64
     * 推回页面是几百次 evaluateJavascript，还要在 JS 那边再拼一遍。这里直接写进缓存目录，
     * 只把进度数字推回去。
     */
    @JavascriptInterface
    public void updateDownload(String url, long expectedBytes) {
        if (closed) return;
        // 自动更新在首页悄悄下着的时候，人也可能在设置页手按一次：两个线程写同一个文件，出来的是个坏包
        if (!updateBusy.compareAndSet(false, true)) {
            js("window.__fsUpdate&&window.__fsUpdate.error(" + JSONObject.quote("A download is already in progress. Please wait.") + ")");
            return;
        }
        try {
            pool.execute(() -> {
                try { download(url, expectedBytes); }
                finally { updateBusy.set(false); }
            });
        } catch (Exception e) {
            updateBusy.set(false);
        }
    }

    /* ---- 自动更新：下好之后不用人点的那一半，见 UpdateInstaller ---- */

    /** 当前网络按不按流量计费。自动下载只在不计费的网络上做；问不到就当计费，宁可不下。 */
    @JavascriptInterface
    public boolean isMetered() {
        try {
            ConnectivityManager cm = (ConnectivityManager) activity.getSystemService(Context.CONNECTIVITY_SERVICE);
            return cm == null || cm.isActiveNetworkMetered();
        } catch (Exception e) {
            return true;
        }
    }

    /** 缓存里躺着的、完整且比装着的新的升级包是哪个版本；没有就是空串。 */
    @JavascriptInterface
    public String updateReady() {
        return updateBusy.get() ? "" : UpdateInstaller.readyVersion(activity);
    }

    /** 这台设备上静默安装值不值得试（Android 12+、允许了「安装未知应用」、系统没在这个版本上拒绝过）。 */
    @JavascriptInterface
    public boolean canSilentUpdate() {
        return UpdateInstaller.canSilent(activity);
    }

    /**
     * 页面说：这个版本下好了，人离开 App 之后就装。传空串是撤销（设置里关掉了自动安装）。
     * 只记在内存里：进程没了就等下回打开首页时页面再说一次。
     */
    @JavascriptInterface
    public void updateArm(String version) {
        armedUpdate = version == null || version.isEmpty() ? null : version;
    }

    /** MainActivity 在人离开之后来问：要装的是哪个版本。 */
    String armedUpdate() {
        return armedUpdate;
    }

    /** 上一次自动安装失败的原因，JSON {version,message}；没有就是空串。 */
    @JavascriptInterface
    public String updateFailure() {
        return UpdateInstaller.failure(activity);
    }

    /** 人离开 App 几秒之后由 MainActivity 调过来。拷文件要时间，放到线程池里。 */
    void installArmedUpdate() {
        String version = armedUpdate;
        if (closed || version == null || updateBusy.get()) return;
        try {
            pool.execute(() -> {
                // 武装之后可能又过了很久：再核对一遍躺着的还是不是那个版本、现在还能不能静默装
                if (!version.equals(UpdateInstaller.readyVersion(activity)) || !UpdateInstaller.canSilent(activity)) return;
                armedUpdate = null;
                UpdateInstaller.commitSilently(activity, updateApk(activity), version);
            });
        } catch (Exception ignored) {
            /* 正在销毁时留待下次启动再武装 */
        }
    }

    /** 升级包的落点。MainActivity 恢复「刚才正等着装」时也要认得这个路径。 */
    static File updateApk(Context ctx) {
        return new File(new File(ctx.getCacheDir(), UPDATE_DIR), UPDATE_APK);
    }

    private void download(String url, long expectedBytes) {
        File apk = updateApk(activity);
        HttpURLConnection c = null;
        try {
            URL target = new URL(url);
            /*
             * 升级包只从 github.com 的 https 地址下——这是唯一一个下下来就要交给系统安装器的文件，
             * 而这个地址来自一段网络响应。跟随的重定向不再查（GitHub 会跳到自己的对象存储上，
             * 那个域名换过几次，钉死它等于哪天悄悄断掉升级），所以这条挡的是
             * 「响应里的 URL 字段被换成了别处」，不是「TLS 被破了」——后者出现时这里挡什么都晚了。
             */
            if (!"https".equals(target.getProtocol()) || !"github.com".equals(target.getHost())) {
                throw new IllegalStateException("Invalid update package URL: " + target.getProtocol() + "://" + target.getHost());
            }

            File dir = apk.getParentFile();
            // 上一次下到一半的残包留着只会碍事，每次从干净的目录开始
            deleteRecursively(dir);
            if (dir == null || (!dir.mkdirs() && !dir.isDirectory())) {
                throw new IllegalStateException("Could not create the cache directory");
            }

            c = (HttpURLConnection) target.openConnection();
            // browser_download_url 会 302 到 objects.githubusercontent.com，两头都是 https，
            // 交给 HttpURLConnection 自己跟就行——上面 run() 里那个手写的循环是为了 http↔https，
            // 这里用不上
            c.setInstanceFollowRedirects(true);
            c.setConnectTimeout(20_000);
            c.setReadTimeout(120_000);
            c.setRequestMethod("GET");
            c.setRequestProperty("User-Agent", USER_AGENT);
            int status = c.getResponseCode();
            if (status != HttpURLConnection.HTTP_OK) throw new IllegalStateException("Server returned " + status);

            // 对方没报长度时退回 Release 里写的那个大小，两个都没有就报 0（页面只显示已下多少）
            long total = c.getContentLengthLong();
            if (total <= 0) total = Math.max(expectedBytes, 0);

            long received = 0;
            long reported = 0;
            try (InputStream in = c.getInputStream(); FileOutputStream os = new FileOutputStream(apk)) {
                byte[] buf = new byte[CHUNK];
                int n;
                while ((n = in.read(buf)) > 0) {
                    os.write(buf, 0, n);
                    received += n;
                    if (received - reported >= PROGRESS_STEP) {
                        reported = received;
                        progress(received, total);
                    }
                }
                // 安装器是另一个进程，读之前得确保字节真的落盘了
                os.getFD().sync();
            }
            progress(received, total);

            // Release 上写着多大就该收到多大。对不上多半是下断了，这种包送进安装器只会白弹一次框
            if (expectedBytes > 0 && received != expectedBytes) {
                throw new IllegalStateException("Received " + received + " bytes; expected " + expectedBytes);
            }
            js("window.__fsUpdate&&window.__fsUpdate.done()");
        } catch (Exception e) {
            //noinspection ResultOfMethodCallIgnored
            apk.delete(); // 半个包不能留在那儿等着被装
            String message = e.getMessage();
            js("window.__fsUpdate&&window.__fsUpdate.error("
                    + JSONObject.quote(message == null || message.isEmpty() ? e.getClass().getSimpleName() : message) + ")");
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private void progress(long received, long total) {
        js("window.__fsUpdate&&window.__fsUpdate.progress(" + received + "," + total + ")");
    }

    private static void deleteRecursively(File f) {
        if (f == null || !f.exists()) return;
        File[] kids = f.listFiles();
        if (kids != null) for (File kid : kids) deleteRecursively(kid);
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    /** 把下好的包交给系统安装器。装不装、什么时候装，从这儿起就是系统和用户的事了。 */
    @JavascriptInterface
    public void updateInstall() {
        if (closed) return;
        File apk = updateApk(activity);
        if (!apk.isFile()) {
            toast(activity.getString(R.string.update_missing));
            return;
        }
        activity.runOnUiThread(() -> {
            if (!closed && !activity.isFinishing() && !activity.isDestroyed()) activity.installUpdate(apk);
        });
    }

    /* ==================== 朗读 ==================== */

    /** WebView 没有 Web Speech API，网页那边把 speechSynthesis 垫到这里。 */
    @JavascriptInterface
    public void speak(String text, String lang, float rate) {
        if (closed) return;
        activity.runOnUiThread(() -> {
            if (closed || activity.isDestroyed()) return;
            pendingSpeech = text;
            pendingLang = lang == null ? "en-US" : lang;
            pendingRate = rate <= 0 ? 1f : rate;
            if (tts == null) {
                tts = new TextToSpeech(activity, status -> {
                    if (closed) return;
                    ttsReady = status == TextToSpeech.SUCCESS;
                    if (ttsReady) activity.runOnUiThread(this::flushSpeech);
                });
                return;
            }
            if (ttsReady) flushSpeech();
        });
    }

    private void flushSpeech() {
        if (closed || tts == null || !ttsReady || pendingSpeech == null) return;
        tts.setLanguage(Locale.forLanguageTag(pendingLang));
        tts.setSpeechRate(pendingRate);
        tts.speak(pendingSpeech, TextToSpeech.QUEUE_FLUSH, null, "lectern");
        pendingSpeech = null;
    }

    @JavascriptInterface
    public void stopSpeaking() {
        activity.runOnUiThread(() -> {
            pendingSpeech = null;
            if (tts != null) tts.stop();
        });
    }

    /* ==================== 导航与杂项 ==================== */

    /** 网页处理完返回键（结算 session、等写入落盘）之后叫宿主真正回退。 */
    @JavascriptInterface
    public void navigateBack() {
        if (closed) return;
        activity.runOnUiThread(() -> {
            if (!closed && !activity.isDestroyed()) activity.goBack();
        });
    }

    /* ==================== 全屏阅读 ==================== */

    /**
     * 收起 / 放回系统栏。阅读器一打开就收起来（见 src/app/fullscreen.ts）：
     * 手机上一篇文章该占整块屏。收起后从屏幕边缘往里划能把系统栏临时叫回来。
     *
     * @JavascriptInterface 的方法跑在 WebView 自己的绑定线程上，碰窗口得回主线程。
     */
    @JavascriptInterface
    public void setFullscreen(boolean hidden) {
        if (closed) return;
        activity.runOnUiThread(() -> {
            if (!closed && !activity.isDestroyed()) activity.setFullscreen(hidden);
        });
    }

    /* ==================== 安全区 ==================== */

    /** 主线程调用。值没变就不推：转屏、软键盘、分屏都会重新派发一遍 insets。 */
    void setInsets(int top, int right, int bottom, int left, int ime, int imeViewport) {
        if (closed || activity.isDestroyed()) return;
        final float density = activity.getResources().getDisplayMetrics().density;
        final String v = px(top, density) + "," + px(right, density)
                + "," + px(bottom, density) + "," + px(left, density)
                + "," + px(ime, density) + "," + px(imeViewport, density);
        if (v.equals(insets)) return;
        insets = v;
        web.evaluateJavascript(
                "window.__fsHost&&window.__fsHost.insets&&window.__fsHost.insets('" + v + "')", null);
    }

    /**
     * 物理像素 → CSS px。页面的 viewport 是 width=device-width, initial-scale=1，
     * 那么 1 CSS px 就是 1dp。
     */
    private static String px(int raw, float density) {
        // Locale.US：德语区的 %.2f 出来是 "12,00"，而逗号正是这串值的分隔符
        return String.format(Locale.US, "%.2f", raw / density);
    }

    /** 页面首屏同步问一次，不必等宿主推。 */
    @JavascriptInterface
    public String insets() {
        return insets;
    }

    @JavascriptInterface
    public String version() {
        try {
            PackageInfo info = activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0);
            return info.versionName == null ? "" : info.versionName;
        } catch (Exception e) {
            return "";
        }
    }

    private void toast(String msg) {
        if (closed) return;
        activity.runOnUiThread(() -> {
            if (!closed && !activity.isDestroyed()) Toast.makeText(activity, msg, Toast.LENGTH_LONG).show();
        });
    }

    synchronized void shutdown() {
        closed = true;
        if (!live.isEmpty()) {
            HttpCall[] active = live.values().toArray(new HttpCall[0]);
            live.clear();
            for (HttpCall call : active) call.aborted = true;
            // disconnect 可能发 TLS close_notify，不能在主线程做
            new Thread(() -> {
                for (HttpCall call : active) {
                    HttpURLConnection c = call.conn;
                    if (c != null) {
                        try {
                            c.disconnect();
                        } catch (Exception ignored) {
                            /* 连接已关闭 */
                        }
                    }
                }
            }, "lectern-http-close").start();
        }
        for (String handle : books.keySet().toArray(new String[0])) closeBook(handle);
        if (recognizer != null) {
            recognizer.close();
            recognizer = null;
        }
        pool.shutdownNow();
        if (tts != null) {
            tts.stop();
            tts.shutdown();
            tts = null;
        }
    }
}
