package ru.miacomsoft.fileserver;

import android.util.Log;

import org.opencv.android.OpenCVLoader;
import org.opencv.core.Core;
import org.opencv.core.CvType;
import org.opencv.core.Mat;
import org.opencv.core.MatOfByte;
import org.opencv.core.MatOfInt;
import org.opencv.core.Point;
import org.opencv.core.Rect;
import org.opencv.core.Scalar;
import org.opencv.imgcodecs.Imgcodecs;
import org.opencv.imgproc.Imgproc;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

/**
 * MISphereConverter — склейка dual-fisheye в equirectangular (Android).
 *
 * Порт алгоритма из проекта 3 (FisheyeConverter.java):
 *   • FOV одного объектива (по умолчанию 195°).
 *   • flipY — отражать результат по вертикали (если «небо» внизу).
 *   • quality — качество JPEG (1..100, по умолчанию 95).
 *
 * ЯДРО:
 *   • Вход: склеенное горизонтально изображение (левая полусфера | правая
 *     полусфера), соотношение W/H ≈ 2:1, чёрные углы.
 *   • Выход: equirectangular, W_out = W, H_out = W/2.
 *   • Проекция: 3D-луч → fisheye-координаты для левой/правой полусферы,
 *     remap + плавный блендинг в зоне vz ∈ [-0.1, 0.1].
 *
 * ПАМЯТЬ:
 *   • Карты искажений и буферы remap строятся горизонтальными полосами
 *     (STRIP_ROWS строк) и освобождаются после каждой полосы. Поэтому
 *     пиковая память не растёт как 8×размер полной панорамы.
 *   • В памяти одновременно остаются только исходный Mat и итоговый Mat.
 *   • largeHeap в манифесте обязателен для крупных файлов.
 */
public class MISphereConverter {

    private static final String TAG = "MISphereConverter";

    public static final double DEFAULT_FOV     = 195.0;
    public static final double MIN_FOV         = 10.0;
    public static final double MAX_FOV         = 359.0;
    public static final int    DEFAULT_QUALITY = 95;
    public static final int    MIN_QUALITY     = 1;
    public static final int    MAX_QUALITY     = 100;

    /** Один раз грузит OpenCV native libs (libopencv_java490.so). */
    private static volatile boolean sOpenCvReady = false;

    private static synchronized boolean ensureOpenCv() {
        if (sOpenCvReady) return true;
        try {
            boolean ok = OpenCVLoader.initLocal();
            sOpenCvReady = ok;
            Log.i(TAG, "OpenCV initLocal: " + ok);
            return ok;
        } catch (Throwable t) {
            Log.e(TAG, "OpenCV init failed", t);
            return false;
        }
    }

    // ── Настройки (instance-level, задаются до старта) ──

    private double fovDegrees = DEFAULT_FOV;
    private volatile boolean flipY = false;
    private volatile int jpegQuality = DEFAULT_QUALITY;

    /** Высота одной полосы обработки (строк equirectangular). */
    private static final int STRIP_ROWS = 64;

    // ══════════════════════════════════════════════════════════════
    //  Конструкторы
    // ══════════════════════════════════════════════════════════════

    public MISphereConverter() {
        ensureOpenCv();
    }

    public MISphereConverter(double fovDegrees, boolean flipY) {
        ensureOpenCv();
        setFov(fovDegrees);
        this.flipY = flipY;
    }

    public MISphereConverter(double fovDegrees, boolean flipY, int quality) {
        ensureOpenCv();
        setFov(fovDegrees);
        this.flipY = flipY;
        setQuality(quality);
    }

    // ══════════════════════════════════════════════════════════════
    //  Настройки
    // ══════════════════════════════════════════════════════════════

    public void setFov(double fovDegrees) {
        if (!Double.isFinite(fovDegrees)) return;
        if (fovDegrees < MIN_FOV) fovDegrees = MIN_FOV;
        if (fovDegrees > MAX_FOV) fovDegrees = MAX_FOV;
        synchronized (this) {
            if (Math.abs(fovDegrees - this.fovDegrees) < 0.01) return;
            this.fovDegrees = fovDegrees;
        }
    }

    public double getFov() { return fovDegrees; }

    public void setFlipY(boolean flipY) { this.flipY = flipY; }

    public boolean isFlipY() { return flipY; }

    public void setQuality(int quality) {
        if (quality < MIN_QUALITY) quality = MIN_QUALITY;
        if (quality > MAX_QUALITY) quality = MAX_QUALITY;
        this.jpegQuality = quality;
    }

    public int getQuality() { return jpegQuality; }

    /**
     * Освободить нативные ресурсы. Сейчас карты и промежуточные Mat
     * создаются/освобождаются внутри processImage полосами, поэтому
     * метод оставлен для совместимости и вызывается после конвертации.
     */
    public void close() {
        // Ничего не кэшируется между вызовами.
    }

    private static void safeRelease(Mat m) {
        if (m != null) {
            try { m.release(); } catch (Throwable ignored) {}
        }
    }

    // ══════════════════════════════════════════════════════════════
    //  Проверка «это fisheye?» по байтам (для детекта при открытии)
    // ══════════════════════════════════════════════════════════════

    /**
     * Проверка по байтам изображения (JPEG/PNG). Использует imdecode
     * + isConvertibleMat. Полное декодирование — дорого; для UI-детекта
     * вызывать в фоне.
     */
    public boolean isConvertible(byte[] imageData) {
        if (!ensureOpenCv()) return false;
        if (imageData == null || imageData.length == 0) return false;

        MatOfByte mob = new MatOfByte(imageData);
        Mat src = null;
        try {
            src = Imgcodecs.imdecode(mob, Imgcodecs.IMREAD_COLOR);
            if (src == null || src.empty()) return false;
            return isConvertibleMat(src);
        } catch (Throwable t) {
            Log.w(TAG, "isConvertible(byte[]) failed", t);
            return false;
        } finally {
            safeRelease(src);
            safeRelease(mob);
        }
    }

    /**
     * Проверка по файлу (нативный путь).
     */
    public boolean isConvertible(Path source) {
        if (!ensureOpenCv()) return false;
        if (source == null) return false;

        Mat src = null;
        try {
            src = Imgcodecs.imread(source.toString());
            if (src == null || src.empty()) return false;
            return isConvertibleMat(src);
        } catch (Throwable t) {
            Log.w(TAG, "isConvertible(Path) failed", t);
            return false;
        } finally {
            safeRelease(src);
        }
    }

    private boolean isConvertibleMat(Mat src) {
        int W = src.cols();
        int H = src.rows();

        double ratio = (double) W / H;
        if (ratio < 1.8 || ratio > 2.2) return false;

        int checkSize = Math.min(W, H) / 10;
        if (checkSize < 10) checkSize = 10;

        double avgCornerBrightness = (
                getBrightness(src, 0, 0, checkSize) +
                        getBrightness(src, W - checkSize, 0, checkSize) +
                        getBrightness(src, 0, H - checkSize, checkSize) +
                        getBrightness(src, W - checkSize, H - checkSize, checkSize)
        ) / 4.0;

        return avgCornerBrightness < 20.0;
    }

    private double getBrightness(Mat img, int x, int y, int size) {
        if (x < 0) x = 0;
        if (y < 0) y = 0;
        if (x + size > img.cols()) size = img.cols() - x;
        if (y + size > img.rows()) size = img.rows() - y;
        if (size <= 0) return 0;

        Mat roi = null;
        try {
            roi = img.submat(y, y + size, x, x + size);
            Scalar mean = Core.mean(roi);
            return (mean.val[0] + mean.val[1] + mean.val[2]) / 3.0;
        } catch (Throwable t) {
            return 0;
        } finally {
            safeRelease(roi);
        }
    }

    // ══════════════════════════════════════════════════════════════
    //  Конвертация: файл → файл
    // ══════════════════════════════════════════════════════════════

    /**
     * Один проход: imread → checkMat → process → imwrite.
     *
     * @return true  — файл сконвертирован;
     *         false — файл не подходит (пропуск), запись не производилась.
     * @throws IOException при ошибке чтения/записи.
     */
    public boolean convertIfNeeded(Path source, Path target) throws IOException {
        if (!ensureOpenCv()) throw new IOException("OpenCV не инициализирован");

        Mat src = null;
        Mat dst = null;
        try {
            src = Imgcodecs.imread(source.toString());
            if (src == null || src.empty()) return false;

            if (!isConvertibleMat(src)) return false;

            dst = processImage(src);
            writeJpeg(dst, target);
            return true;
        } finally {
            safeRelease(src);
            safeRelease(dst);
        }
    }

    /**
     * Принудительная конвертация (без проверки isConvertibleMat).
     * Полезно, если пользователь сам сказал «это fisheye, не проверяй».
     */
    public void convert(Path source, Path target) throws IOException {
        if (!ensureOpenCv()) throw new IOException("OpenCV не инициализирован");

        Mat src = null;
        Mat dst = null;
        try {
            src = Imgcodecs.imread(source.toString());
            if (src == null || src.empty()) {
                throw new IOException("Не удалось прочитать: " + source);
            }
            dst = processImage(src);
            writeJpeg(dst, target);
        } finally {
            safeRelease(src);
            safeRelease(dst);
        }
    }

    private void writeJpeg(Mat dst, Path target) throws IOException {
        if (target.getParent() != null) {
            try { Files.createDirectories(target.getParent()); }
            catch (IOException ignored) {}
        }

        String outPath = target.toString();
        if (!outPath.toLowerCase().endsWith(".jpg")
                && !outPath.toLowerCase().endsWith(".jpeg")) {
            int dotIndex = outPath.lastIndexOf('.');
            outPath = (dotIndex > 0 ? outPath.substring(0, dotIndex) : outPath) + ".jpg";
        }

        MatOfInt params = new MatOfInt(Imgcodecs.IMWRITE_JPEG_QUALITY, jpegQuality);
        boolean ok;
        try {
            ok = Imgcodecs.imwrite(outPath, dst, params);
        } finally {
            safeRelease(params);
        }
        if (!ok) {
            throw new IOException("Не удалось записать: " + outPath);
        }
    }

    // ══════════════════════════════════════════════════════════════
    //  Конвертация: byte[] → byte[]  (для WebView / Bridge)
    // ══════════════════════════════════════════════════════════════

    /**
     * Один проход по байтам (JPEG/PNG на входе, JPEG на выходе).
     * Если файл не подходит — возвращает null.
     *
     * @param imageData    входные байты
     * @param checkFormat  false — не проверять isConvertibleMat
     *                     (пользователь сам сказал «это fisheye»)
     */
    public byte[] convertIfNeeded(byte[] imageData, boolean checkFormat) throws IOException {
        if (!ensureOpenCv()) throw new IOException("OpenCV не инициализирован");
        if (imageData == null || imageData.length == 0) return null;

        MatOfByte mob = new MatOfByte(imageData);
        Mat src = null;
        Mat dst = null;
        try {
            src = Imgcodecs.imdecode(mob, Imgcodecs.IMREAD_COLOR);
            if (src == null || src.empty()) return null;

            if (checkFormat && !isConvertibleMat(src)) return null;

            dst = processImage(src);

            MatOfByte outMob = new MatOfByte();
            MatOfInt params = new MatOfInt(Imgcodecs.IMWRITE_JPEG_QUALITY, jpegQuality);
            try {
                Imgcodecs.imencode(".jpg", dst, outMob, params);
                return outMob.toArray();
            } finally {
                safeRelease(outMob);
                safeRelease(params);
            }
        } finally {
            safeRelease(src);
            safeRelease(dst);
            safeRelease(mob);
        }
    }

    // ══════════════════════════════════════════════════════════════
    //  Полосовая обработка: карты и буферы не занимают полный кадр
    // ══════════════════════════════════════════════════════════════

    private Mat processImage(Mat src) {
        int W = src.cols();
        int H = src.rows();
        int halfW = W / 2;
        int W_out = W;
        int H_out = W / 2;

        Mat leftImg  = new Mat(src, new Rect(0, 0, halfW, H));
        Mat rightImg = new Mat(src, new Rect(halfW, 0, halfW, H));

        // Итоговая панорама — единственный полноразмерный буфер,
        // кроме исходного Mat.
        Mat dst = new Mat(H_out, W_out, CvType.CV_8UC3);
        try {
            final double fovRad = Math.toRadians(fovDegrees);
            float R = Math.min(halfW, H_out) / 2.0f;
            float cx = halfW / 2.0f;
            float cy = H_out / 2.0f;

            for (int y0 = 0; y0 < H_out; y0 += STRIP_ROWS) {
                int rows = Math.min(STRIP_ROWS, H_out - y0);
                int count = rows * W_out;

                float[] arrXL = new float[count];
                float[] arrYL = new float[count];
                float[] arrXR = new float[count];
                float[] arrYR = new float[count];
                float[] arrMask = new float[count];

                int idx = 0;
                for (int yy = 0; yy < rows; yy++) {
                    int y = y0 + yy;
                    double lat = (y / (double) H_out) * Math.PI - Math.PI / 2.0;
                    for (int x = 0; x < W_out; x++) {
                        double lon = (x / (double) W_out) * 2 * Math.PI - Math.PI;
                        double vx = Math.cos(lat) * Math.sin(lon);
                        double vy = Math.sin(lat);
                        double vz = Math.cos(lat) * Math.cos(lon);

                        double theta_L = Math.acos(Math.max(-1.0, Math.min(1.0, vz)));
                        double phi_L = Math.atan2(vx, vy);
                        double r_L = (R * theta_L) / (fovRad / 2.0);
                        arrXL[idx] = (float) (cx + r_L * Math.sin(phi_L));
                        arrYL[idx] = (float) (cy + r_L * Math.cos(phi_L));

                        double theta_R = Math.acos(Math.max(-1.0, Math.min(1.0, -vz)));
                        double phi_R = Math.atan2(-vx, vy);
                        double r_R = (R * theta_R) / (fovRad / 2.0);
                        arrXR[idx] = (float) (cx + r_R * Math.sin(phi_R));
                        arrYR[idx] = (float) (cy + r_R * Math.cos(phi_R));

                        double m = 0.5 + (vz / 0.2);
                        arrMask[idx] = (float) Math.max(0.0, Math.min(1.0, m));
                        idx++;
                    }
                }

                Mat mapXL = null, mapYL = null, mapXR = null, mapYR = null;
                Mat mask = null, mask3 = null, invMask3 = null;
                Mat dstL = null, dstR = null, blendL = null, blendR = null;
                Mat stripDst = null, flipped = null;
                try {
                    mapXL = new Mat(rows, W_out, CvType.CV_32FC1);
                    mapYL = new Mat(rows, W_out, CvType.CV_32FC1);
                    mapXR = new Mat(rows, W_out, CvType.CV_32FC1);
                    mapYR = new Mat(rows, W_out, CvType.CV_32FC1);
                    mask  = new Mat(rows, W_out, CvType.CV_32FC1);

                    mapXL.put(0, 0, arrXL);
                    mapYL.put(0, 0, arrYL);
                    mapXR.put(0, 0, arrXR);
                    mapYR.put(0, 0, arrYR);
                    mask.put(0, 0, arrMask);

                    mask3 = new Mat();
                    invMask3 = new Mat();
                    Imgproc.cvtColor(mask, mask3, Imgproc.COLOR_GRAY2BGR);
                    Core.absdiff(mask3, new Scalar(1, 1, 1), invMask3);

                    dstL = new Mat();
                    dstR = new Mat();
                    blendL = new Mat();
                    blendR = new Mat();
                    stripDst = new Mat();

                    Imgproc.remap(leftImg, dstL, mapXL, mapYL,
                            Imgproc.INTER_LINEAR, Core.BORDER_CONSTANT, new Scalar(0, 0, 0));
                    Imgproc.remap(rightImg, dstR, mapXR, mapYR,
                            Imgproc.INTER_LINEAR, Core.BORDER_CONSTANT, new Scalar(0, 0, 0));

                    Core.multiply(dstL, mask3, blendL, 1.0, CvType.CV_8UC3);
                    Core.multiply(dstR, invMask3, blendR, 1.0, CvType.CV_8UC3);
                    Core.add(blendL, blendR, stripDst);

                    if (flipY) {
                        flipped = new Mat();
                        Core.flip(stripDst, flipped, 0);
                        int targetY = H_out - (y0 + rows);
                        flipped.copyTo(dst.submat(targetY, targetY + rows, 0, W_out));
                    } else {
                        stripDst.copyTo(dst.submat(y0, y0 + rows, 0, W_out));
                    }
                } finally {
                    safeRelease(mapXL);
                    safeRelease(mapYL);
                    safeRelease(mapXR);
                    safeRelease(mapYR);
                    safeRelease(mask);
                    safeRelease(mask3);
                    safeRelease(invMask3);
                    safeRelease(dstL);
                    safeRelease(dstR);
                    safeRelease(blendL);
                    safeRelease(blendR);
                    safeRelease(stripDst);
                    safeRelease(flipped);
                }
            }
            return dst;
        } catch (Throwable t) {
            safeRelease(dst);
            throw t;
        } finally {
            safeRelease(leftImg);
            safeRelease(rightImg);
        }
    }
}
