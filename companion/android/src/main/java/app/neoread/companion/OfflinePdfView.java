package app.neoread.companion;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.pdf.PdfRenderer;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.view.GestureDetector;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

/** Renders only the selected figure, directly from the matching private PDF. */
final class OfflinePdfView extends LinearLayout {
    @FunctionalInterface interface Source { ParcelFileDescriptor open() throws IOException; }
    record Crop(double x, double y, double width, double height) {
        RectF onPage(int w, int h) {
            if (!(x >= 0 && x < 1 && y >= 0 && y < 1 && width > 0 && height > 0 && x + width <= 1.001 && y + height <= 1.001)) {
                return null;
            }
            // Layout bounds are fractions of the rotated page, with a top-left origin.
            // Preserve a small margin around the detected region for strokes and labels.
            return new RectF((float) Math.max(0, x * w - 2), (float) Math.max(0, y * h - 2),
                    (float) Math.min(w, (x + width) * w + 2), (float) Math.min(h, (y + height) * h + 2));
        }
    }
    private record Frame(float x, float y, float scale, RectF area,
                         int left, int top, int width, int height) {}
    private record Tile(Frame frame, Bitmap bitmap) {}

    private final ExecutorService render = Executors.newSingleThreadExecutor();
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final PageSurface surface;
    private final TextView status;
    private final Button zoomOut, zoomIn, fit;
    private final String location;
    private Consumer<String> opened;
    private volatile boolean closed;
    private boolean busy = true, rendering, redrawPending;
    private Frame lastFrame;
    // PdfRenderer and its current page are used only on the render thread.
    private PdfRenderer renderer;
    private PdfRenderer.Page page;

    OfflinePdfView(Context context, Runnable close, int pageNumber, Crop crop, Source source, Consumer<String> opened) {
        super(context);
        this.opened = opened;
        location = "第 " + pageNumber + " 页";
        setOrientation(VERTICAL);
        setBackgroundColor(Color.rgb(248, 248, 243));
        setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_YES);
        if (android.os.Build.VERSION.SDK_INT >= 28) setAccessibilityPaneTitle("高清图表");
        setFocusable(true);
        LinearLayout header = new LinearLayout(context);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.addView(button("返回阅读", close));
        TextView title = new TextView(context);
        title.setText("高清图表"); title.setTextColor(Color.BLACK); title.setTextSize(20);
        header.addView(title, new LayoutParams(0, -2, 1));
        addView(header);

        surface = new PageSurface(context);
        addView(surface, new LayoutParams(-1, 0, 1));
        status = new TextView(context);
        status.setGravity(Gravity.CENTER); status.setTextColor(Color.BLACK);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        status.setText("正在载入高清图表…");
        addView(status);

        LinearLayout zoom = new LinearLayout(context);
        zoom.setGravity(Gravity.CENTER);
        zoomOut = button("−", () -> surface.zoomCenter(1 / 1.6f));
        zoomOut.setContentDescription("缩小");
        fit = button("适应", surface::fitPage);
        fit.setContentDescription("适应屏幕");
        zoomIn = button("＋", () -> surface.zoomCenter(1.6f));
        zoomIn.setContentDescription("放大");
        zoom.addView(zoomOut); zoom.addView(fit); zoom.addView(zoomIn); addView(zoom);

        updateZoom();
        render.execute(() -> {
            try {
                if (closed) return;
                ParcelFileDescriptor descriptor = source.open();
                if (descriptor == null) throw new IOException();
                try { renderer = new PdfRenderer(descriptor); }
                catch (IOException | RuntimeException e) { descriptor.close(); throw e; }
                if (pageNumber > renderer.getPageCount()) throw new IOException();
                page = renderer.openPage(pageNumber - 1);
                RectF region = crop.onPage(page.getWidth(), page.getHeight());
                if (region == null || region.isEmpty()) throw new IOException();
                ui.post(() -> { if (!closed) surface.show(region); });
            } catch (IOException | RuntimeException e) {
                ui.post(() -> finishOpening("无法从当前版本定位或读取高清图表。"));
            }
        });
    }

    private Button button(String label, Runnable run) {
        Button button = new Button(getContext());
        button.setText(label); button.setOnClickListener(v -> run.run());
        return button;
    }

    private void finishOpening(String error) {
        if (opened == null) return;
        var callback = opened;
        opened = null;
        callback.accept(error);
    }

    private void renderVisible() {
        if (closed) return;
        if (rendering) { redrawPending = true; return; }
        redrawPending = false;
        Frame frame = surface.frame();
        if (frame == null || frame.equals(lastFrame)) return;
        lastFrame = frame;
        rendering = true;
        render.execute(() -> {
            Bitmap bitmap = null;
            try {
                if (closed) return;
                // Re-render the visible rectangle at display resolution. Zoom does not increase
                // bitmap size, or depend on any earlier render or synchronized PNG.
                double sample = Math.min(1, Math.min(2400.0 / Math.max(frame.width(), frame.height()),
                        Math.sqrt(3_500_000.0 / ((double) frame.width() * frame.height()))));
                bitmap = Bitmap.createBitmap(Math.max(1, (int) Math.floor(frame.width() * sample)),
                        Math.max(1, (int) Math.floor(frame.height() * sample)), Bitmap.Config.ARGB_8888);
                bitmap.eraseColor(Color.WHITE);
                Matrix transform = new Matrix();
                transform.setScale((float) (frame.scale() * sample), (float) (frame.scale() * sample));
                transform.postTranslate((float) ((frame.x() - frame.left() - frame.area().left * frame.scale()) * sample),
                        (float) ((frame.y() - frame.top() - frame.area().top * frame.scale()) * sample));
                page.render(bitmap, null, transform, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);
            } catch (RuntimeException e) {
                if (bitmap != null) bitmap.recycle();
                bitmap = null;
            }
            Bitmap finished = bitmap;
            ui.post(() -> {
                rendering = false;
                if (closed) {
                    if (finished != null) finished.recycle();
                } else if (finished == null) renderFailed();
                else {
                    surface.display(new Tile(frame, finished));
                    if (busy) {
                        busy = false;
                        surface.setContentDescription("高清图表，" + location);
                        status.setText(location);
                        updateZoom();
                        finishOpening(null);
                    }
                }
                if (redrawPending) renderVisible();
            });
        });
    }

    private void renderFailed() {
        if (busy) finishOpening("无法绘制高清图表。");
        else status.setText(location + " · 暂时无法重绘放大区域。");
    }

    private void updateZoom() {
        boolean ready = !busy && surface.area != null;
        zoomIn.setEnabled(ready && surface.scale < surface.minimum * 12);
        zoomOut.setEnabled(ready && surface.scale > surface.minimum);
        fit.setEnabled(zoomOut.isEnabled());
    }

    void close() {
        closed = true;
        finishOpening(null);
        surface.clear();
        render.execute(() -> {
            if (page != null) page.close();
            if (renderer != null) renderer.close();
        });
        render.shutdown();
    }

    private final class PageSurface extends View {
        private final Paint paint = new Paint(Paint.FILTER_BITMAP_FLAG);
        private final RectF target = new RectF();
        private final Runnable refresh = OfflinePdfView.this::renderVisible;
        private final ScaleGestureDetector pinch;
        private final GestureDetector drag;
        private RectF area;
        private Tile base, detail;
        private float minimum, scale, x, y;

        PageSurface(Context context) {
            super(context);
            setBackgroundColor(Color.rgb(225, 226, 221));
            setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_YES);
            pinch = new ScaleGestureDetector(context, new ScaleGestureDetector.SimpleOnScaleGestureListener() {
                @Override public boolean onScale(ScaleGestureDetector gesture) {
                    zoom(gesture.getScaleFactor(), gesture.getFocusX(), gesture.getFocusY());
                    return true;
                }
            });
            pinch.setQuickScaleEnabled(false);
            drag = new GestureDetector(context, new GestureDetector.SimpleOnGestureListener() {
                @Override public boolean onDown(MotionEvent event) { return true; }
                @Override public boolean onScroll(MotionEvent down, MotionEvent move, float dx, float dy) {
                    if (area != null && !busy && !pinch.isInProgress() && move.getPointerCount() == 1) {
                        x -= dx; y -= dy; changed();
                    }
                    return true;
                }
                @Override public boolean onDoubleTap(MotionEvent event) {
                    zoom(scale > minimum ? minimum / scale : 2.5f, event.getX(), event.getY());
                    return true;
                }
            });
        }

        @Override public boolean onTouchEvent(MotionEvent event) {
            pinch.onTouchEvent(event); drag.onTouchEvent(event);
            return true;
        }

        @Override protected void onSizeChanged(int w, int h, int oldW, int oldH) { fitPage(); }

        void clear() {
            removeCallbacks(refresh);
            base = detail = null;
            area = null;
            setContentDescription(null);
            invalidate();
        }

        void show(RectF region) { area = region; fitPage(); }

        void fitPage() {
            if (area == null || getWidth() == 0 || getHeight() == 0) return;
            minimum = scale = Math.min(getWidth() / area.width(), getHeight() / area.height());
            constrain();
            updateZoom();
            invalidate();
            renderVisible();
        }

        private float bound(float offset, float size, int view) {
            return size <= view ? (view - size) / 2 : Math.max(view - size, Math.min(0, offset));
        }

        private void constrain() {
            x = bound(x, area.width() * scale, getWidth());
            y = bound(y, area.height() * scale, getHeight());
        }

        void zoomCenter(float factor) { zoom(factor, getWidth() / 2f, getHeight() / 2f); }

        private void zoom(float factor, float focusX, float focusY) {
            if (area == null || busy) return;
            float next = Math.max(minimum, Math.min(minimum * 12, scale * factor));
            float ratio = next / scale;
            x = focusX - (focusX - x) * ratio;
            y = focusY - (focusY - y) * ratio;
            scale = next;
            changed();
        }

        private void changed() {
            constrain();
            updateZoom();
            invalidate();
            removeCallbacks(refresh);
            postDelayed(refresh, 70);
        }

        Frame frame() {
            if (area == null || getWidth() == 0 || getHeight() == 0) return null;
            int left = Math.max(0, (int) Math.floor(x)), top = Math.max(0, (int) Math.floor(y));
            int right = Math.min(getWidth(), Math.max(left + 1, (int) Math.ceil(x + area.width() * scale)));
            int bottom = Math.min(getHeight(), Math.max(top + 1, (int) Math.ceil(y + area.height() * scale)));
            return new Frame(x, y, scale, area, left, top, right - left, bottom - top);
        }

        void display(Tile tile) {
            if (tile.frame().scale() <= minimum || base == null) {
                base = tile;
                detail = null;
            } else detail = tile;
            invalidate();
        }

        @Override protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            if (base == null) return;
            canvas.save();
            canvas.clipRect(x, y, x + area.width() * scale, y + area.height() * scale);
            drawTile(canvas, base);
            if (detail != null) drawTile(canvas, detail);
            canvas.restore();
        }

        private void drawTile(Canvas canvas, Tile tile) {
            Frame frame = tile.frame();
            float ratio = scale / frame.scale();
            float left = x + (frame.left() - frame.x()) * ratio;
            float top = y + (frame.top() - frame.y()) * ratio;
            target.set(left, top, left + frame.width() * ratio, top + frame.height() * ratio);
            canvas.drawBitmap(tile.bitmap(), null, target, paint);
        }
    }
}
