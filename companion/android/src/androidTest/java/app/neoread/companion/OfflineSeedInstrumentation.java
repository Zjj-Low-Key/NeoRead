package app.neoread.companion;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.pdf.PdfDocument;
import android.os.Build;
import android.os.Bundle;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;

/** Seeds a fresh, isolated emulator so the actual WebView and PDF controls can be exercised offline. */
public final class OfflineSeedInstrumentation extends Instrumentation {
    private boolean explicitlyRequested;

    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        explicitlyRequested = arguments != null && "synthetic-offline".equals(arguments.getString("fixture"));
        start();
    }

    @Override public void onStart() {
        Bundle report = new Bundle();
        if (!explicitlyRequested || !(Build.HARDWARE.equals("ranchu") || Build.HARDWARE.equals("goldfish"))) {
            report.putString("stream", "\nRefusing to seed outside an explicitly requested emulator test.\n");
            finish(Activity.RESULT_CANCELED, report);
            return;
        }
        Context app = getTargetContext();
        File root = new File(app.getNoBackupFilesDir(), "offline-library");
        if (root.exists() || app.getSharedPreferences("computer", Context.MODE_PRIVATE).contains("record")) {
            report.putString("stream", "\nRefusing to seed: the emulator already has a cache or pairing.\n");
            finish(Activity.RESULT_CANCELED, report);
            return;
        }
        try {
            seed(app, root);
            report.putString("stream", "\nSeeded synthetic papers with matching, stale, and legacy figure coordinates.\n");
            finish(Activity.RESULT_OK, report);
        } catch (Exception e) {
            report.putString("stream", "\nCould not seed isolated emulator: " + e.getClass().getSimpleName() + "\n");
            finish(Activity.RESULT_CANCELED, report);
        }
    }

    private static void seed(Context app, File root) throws Exception {
        JSONObject pair = new JSONObject().put("v", 3).put("host", "100.64.0.99").put("port", PrivateSocket.PORT)
                .put("pin", "1111111111111111111111111111111111111111111111111111111111111111")
                .put("token", "2222222222222222222222222222222222222222222222222222222222222222");
        Connection connection = new Connection(app, pair, false);
        String source = "This text is saved on the phone.";
        JSONObject block = new JSONObject().put("id", "p1-b1").put("page", 1).put("label", "text").put("text", source)
                .put("translation", new JSONObject().put("status", "complete").put("sentences", new JSONArray()
                        .put(new JSONObject().put("source", source).put("target", "文字已离线保存。"))));
        JSONObject annotation = new JSONObject().put("id", "fixture-mark").put("kind", "highlight").put("page", 2)
                .put("text", "Highlighted fixture text").put("note", "Synthetic Annotation");
        Map<String, byte[]> data = new HashMap<>();
        JSONObject pdf = asset(data, original());
        JSONObject image = asset(data, picture());
        JSONArray papers = new JSONArray(), entries = new JSONArray();
        String[] titles = {"Synthetic Offline Paper", "Synthetic Stale Layout", "Synthetic Legacy Layout"};
        String[] versions = {"current", "stale", "unknown"};
        for (int i = 0; i < titles.length; i++) {
            String id = (i + 1) + "2345678123456781234567812345678";
            JSONObject paper = new JSONObject().put("id", id).put("title", titles[i])
                    .put("author", "Fixture Author").put("favorite", true).put("readingStatus", "reading")
                    .put("folders", new JSONArray().put("Fixture/Science")).put("tags", new JSONArray().put("synthetic"));
            // In the stale layout the figure was on page 2, at coordinates now in blank space.
            int oldPage = i == 1 ? 2 : 1;
            String figureId = "p" + oldPage + "-b2";
            JSONObject bounds = new JSONObject().put("x", .06).put("y", i == 0 ? 140.0 / 600 : .65)
                    .put("width", 351.0 / 400).put("height", .2);
            JSONObject figure = new JSONObject().put("id", figureId).put("page", oldPage).put("label", "image").put("image", true)
                    .put("bounds", bounds);
            JSONObject reading = new JSONObject().put("paper", paper).put("blocks", new JSONArray().put(block).put(figure))
                    .put("note", "Synthetic Offline Note").put("annotations", new JSONArray().put(annotation))
                    .put("layoutPdfVersion", versions[i]);
            if (i < 2) reading.put("layoutPdfSha256", i == 0 ? pdf.getString("hash") : pair.getString("pin"));
            papers.put(paper);
            JSONObject preview = new JSONObject().put("id", figureId).put("hash", image.getString("hash")).put("bytes", image.getLong("bytes"));
            entries.put(new JSONObject().put("id", id).put("pdf", pdf).put("reading", asset(data, json(reading)))
                    .put("images", new JSONArray().put(preview)));
        }
        // Optional published-note fixture for the offline WebView smoke test.
        // The normal verifier below hashes and commits these blobs just like a Mac download.
        File studyFixture = new File(app.getFilesDir(), "study-fixture.json");
        JSONArray studies = new JSONArray();
        if (studyFixture.isFile()) {
            JSONArray rows = new JSONArray(new String(java.nio.file.Files.readAllBytes(studyFixture.toPath()), StandardCharsets.UTF_8));
            for (int i = 0; i < rows.length(); i++) {
                JSONObject row = rows.getJSONObject(i), entry = row.getJSONObject("entry");
                data.put(entry.getString("hash"), row.getString("body").getBytes(StandardCharsets.UTF_8));
                studies.put(entry);
            }
        }
        var manifest = new OfflineLibrary.Manifest(json(new JSONObject().put("version", 1)
                .put("libraryId", "88888888888888888888888888888888").put("papers", papers)
                .put("categories", new JSONArray().put("Fixture/Science")).put("includeChildren", true)
                .put("entries", entries).put("studies", studies)));
        new OfflineLibrary(root).sync(connection.offlineOwner, manifest, new OfflineLibrary.Transfer(),
                (asset, receive) -> receive.save(0, new ByteArrayInputStream(data.get(asset.hash()))), (done, bytes, files, total) -> { });
        Connection.save(app, pair);
    }

    private static JSONObject asset(Map<String, byte[]> data, byte[] value) throws Exception {
        String hash = OfflineLibrary.hex(OfflineLibrary.digest().digest(value));
        data.put(hash, value);
        return new JSONObject().put("hash", hash).put("bytes", value.length);
    }

    private static byte[] json(JSONObject json) { return json.toString().getBytes(StandardCharsets.UTF_8); }

    private static byte[] original() throws Exception {
        PdfDocument pdf = new PdfDocument();
        try (ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
            Paint title = new Paint(Paint.ANTI_ALIAS_FLAG);
            Paint detail = new Paint(Paint.ANTI_ALIAS_FLAG);
            detail.setColor(Color.WHITE);
            detail.setTextSize(4);
            detail.setStrokeWidth(.25f);
            title.setTextSize(28);
            for (int i = 1; i <= 2; i++) {
                PdfDocument.Page page = pdf.startPage(new PdfDocument.PageInfo.Builder(400, 600, i).create());
                page.getCanvas().drawText("Synthetic original page " + i, 24, 64, title);
                title.setColor(i == 1 ? Color.rgb(42, 87, 156) : Color.rgb(156, 87, 42));
                page.getCanvas().drawRect(24, 140, 375, 260, title);
                for (int tick = 0; tick < 100; tick++) {
                    float x = 150 + .95f * tick;
                    page.getCanvas().drawLine(x, 197, x, tick % 10 == 0 ? 201 : 199, detail);
                }
                page.getCanvas().drawText("PDF-only: thin ticks and label " + i, 174, 195, detail);
                title.setColor(Color.BLACK);
                pdf.finishPage(page);
            }
            pdf.writeTo(bytes);
            return bytes.toByteArray();
        } finally { pdf.close(); }
    }

    private static byte[] picture() throws Exception {
        Bitmap bitmap = Bitmap.createBitmap(96, 60, Bitmap.Config.ARGB_8888);
        try (ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
            bitmap.eraseColor(Color.rgb(42, 87, 156));
            if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, bytes)) throw new IllegalStateException("Fixture PNG");
            return bytes.toByteArray();
        } finally { bitmap.recycle(); }
    }
}
