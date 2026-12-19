// Video-only compositor for the calibrated warm wood studio. Positions on the
// 1920x1080 plate describe its neckline, desk and boom, not a particular take.
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <deque>
#include <memory>
#include <vector>

namespace {
using namespace std;
using B = unsigned char;
constexpr int W = 1920, H = 1080, w = 1280, h = 720;
float lim(float a, float lo = 0, float hi = 1) { return min(hi, max(lo, a)); }
float smooth(float a, float b, float v) {
    float t = lim((v - a) / (b - a));
    return t * t * (3 - 2 * t);
}
float mix(float a, float b, float t) { return a + (b - a) * t; }
B byte1(float x) { return (B)(lim(x, 0, 255) + .5f); }
struct P {
    float x = 0, y = 0;
    P operator+(P b) const { return {x + b.x, y + b.y}; }
    P operator*(float f) const { return {x * f, y * f}; }
};

struct Face {
    P jaw[17], temple;
    float slope, sz;
    float shoulders[2];
};
struct Frame {
    Face face;
    vector<B> matte;
    int mw, mh;
    B pixels[h][w][4];
};
B plate[H][W][3], base[H][W][3], out[H][W][3];
float light[h + 1][w + 1];
void cleanStage() {
    memcpy(base, plate, sizeof(base));
    for (int y = 0; y < 536; y++)
        for (int x = 720; x <= 1210; x++) {
            float d = abs(x - 967), a = smooth(12, 68, y) * smooth(238, 173, d);
            if (y >= 378)
                a *= smooth(207, 151, d);
            if (y >= 423)
                a *= smooth(166, 133, d);
            // Taper the top of the replacement neck so it never peeks out behind a tilted jaw.
            float radius = 57 + 27 * smooth(436, 502, y) + max(0, y - 505) * .22f;
            float neck = smooth(423, 454, y) * smooth(radius, radius - 5, d);
            a *= 1 - neck;
            if (y > 480)
                a *= smooth(519 - max(0.f, d - 88) * .20, 504 - max(0.f, d - 88) * .18, y);
            for (int k = 0; k < 3; k++) {
                float col = mix(plate[y][733 - (x % 19)][k], plate[y][1210 + x % 11][k], (x - 720.f) / 490);
                float bg = plate[y][x][k];
                if (y >= 432 && y <= 526 && d < 92) {
                    float sy = 523 - abs(x - 967) * .04;
                    float v = plate[(int)sy][min(1046, max(x, 889))][k];
                    bg = mix(bg, v, smooth(528, 508, y) * smooth(92, 79, d));
                }
                base[y][x][k] = byte1(mix(bg, col, a));
            }
        }
}
float val(int x, int y) { return light[(int)lim(y, 0, h)][(int)lim(x, 0, w)]; }
float blur(int x, int y, int r) {
    int x0 = max(x - r, 0), y0 = max(y - r, 0), x1 = min(w, x + r + 1), y1 = min(h, y + r + 1);
    return (val(x1, y1) + val(x0, y0) - val(x0, y1) - val(x1, y0)) / ((x1 - x0) * (y1 - y0));
}

float shoulder(const unsigned char *mask, int mw, int mh, float cx, float cy, float faceWidth, int sign) {
    if (!mask || mw <= 0 || mh <= 0 || faceWidth <= 0.f || (sign != -1 && sign != 1))
        return -1.f;
    const float sx = mw / 1280.f, sy = mh / 720.f;
    const int y0 = std::clamp(int((cy + 0.18f * faceWidth) * sy), 0, mh);
    std::array<float, 11> ys{};
    int n = 0;
    for (int i = 0; i < 11; ++i) {
        int mx = int((cx + sign * faceWidth * (0.72f + 0.028f * i)) * sx);
        if (mx < 0 || mx >= mw)
            continue;
        for (int my = y0; my < mh; ++my) {
            if (mask[my * mw + mx] >= 128) {
                if (my == y0 || my > mh - 6)
                    break;
                ys[n++] = my / sy;
                break;
            }
        }
    }
    if (n < 4)
        return -1.f;
    auto mid = ys.begin() + n / 2;
    std::nth_element(ys.begin(), mid, ys.begin() + n);
    return *mid;
}

bool readFrame(Frame &frame) {
    float data[36];
    if (fread(data, sizeof(data), 1, stdin) != 1)
        return false;
    for (float v : data)
        if (!isfinite(v))
            return false;
    if (data[0] < 64 || data[1] < 64 || data[0] > 4096 || data[1] > 4096)
        return false;
    int mw = frame.mw = int(data[0]), mh = frame.mh = int(data[1]);
    auto &f = frame.face;
    for (int k = 0; k < 17; k++) {
        P p{data[2 + 2 * k], data[3 + 2 * k]};
        if (p.x < 2 || p.x > w - 2 || p.y < 2 || p.y > h - 2)
            return false;
        f.jaw[k] = p;
    }
    f.temple = (f.jaw[0] + f.jaw[16]) * .5f;
    f.sz = f.jaw[0].x - f.jaw[16].x;
    if (f.sz < 112 || f.sz > 480)
        return false;
    f.slope = (f.jaw[0].y - f.jaw[16].y) / f.sz;
    if (abs(f.slope) > .52f || f.jaw[8].y < f.temple.y + f.sz * .4f)
        return false;
    frame.matte.resize(size_t(mw) * mh);
    if (fread(frame.matte.data(), 1, frame.matte.size(), stdin) != frame.matte.size() ||
        fread(frame.pixels, 1, sizeof(frame.pixels), stdin) != sizeof(frame.pixels))
        return false;
    for (int i = 0; i < 2; i++)
        f.shoulders[i] = shoulder(frame.matte.data(), mw, mh, f.temple.x, f.temple.y, f.sz, 2 * i - 1);
    return true;
}

// Keep the boom and the desk pinned. A soft shoulder field carries the neckline,
// shirt folds and sleeves; movement falls off before the forearms and shelves.
void dress(float neckX, float neckY, float left, float right, float lean) {
    memcpy(out, base, sizeof(out));
    for (int y = 386; y < 1010; y++) {
        float body = smooth(386, 500, y) * smooth(1010, 732, y);
        for (int x = 475; x < 1460; x++) {
            float d = x - 967, dist = abs(d);
            float collar = smooth(181, 70, dist) * smooth(760, 504, y);
            float top = 491 + max(0.f, dist - 92) * .38f;
            float field = max(body * smooth(top - 60, top + 15, y) * smooth(471, 345, dist),
                              collar * smooth(386, 434, y));
            // Keep the microphone silhouette outside the moving region.
            float mic = smooth(541, 647, y) * smooth(852, 790, x + .62f * (y - 660));
            float weight = field * (1 - mic);
            if (weight < .0001f)
                continue;
            float dy = mix(left, right, smooth(-238, 238, d));
            float u = x - weight * mix(lean, neckX, collar);
            float v = y - weight * mix(dy, neckY, collar);
            int j = int(v), i = int(u);
            for (int k = 0; k < 3; k++)
                out[y][x][k] = byte1(mix(mix(base[j][i][k], base[j][i + 1][k], u - i),
                                         mix(base[j + 1][i][k], base[j + 1][i + 1][k], u - i), v - j));
        }
    }
}

struct Calibration {
    P origin{};
    float angle = 0, size = 0, shoulderY[2] = {0, 0}, fill = 0;
};

void compose(const Frame &frame, const vector<Face> &faces, int j, Calibration &ref) {
    const auto &f = frame.face;
    const auto &input = frame.pixels;
    P avg{};
    float ang = 0, sz = 0, den = 0;
    P jaw[17]{};
    float shoulders[2] = {}, valid[2] = {};
    for (int i = max(0, j - 6); i <= min(j + 6, int(faces.size()) - 1); i++) {
        const auto &t = faces[i];
        float g = exp(-.5f * (i - j) * (i - j) / 5.f);
        avg = avg + t.temple * g;
        ang += g * t.slope;
        sz += g * t.sz;
        den += g;
        for (int k = 0; k < 17; k++)
            jaw[k] = jaw[k] + t.jaw[k] * g;
        for (int k = 0; k < 2; k++)
            if (t.shoulders[k] > 0) {
                shoulders[k] += g * t.shoulders[k];
                valid[k] += g;
            }
    }
    avg = avg * (1 / den);
    ang /= den;
    sz /= den;
    for (int k = 0; k < 17; k++)
        jaw[k] = jaw[k] * (.43f / den) + f.jaw[k] * .57f;
    if (j == 0) {
        ref.origin = avg;
        ref.angle = atan(ang);
        ref.size = sz;
    }
    float scale = 232.f / ref.size * pow(ref.size / lim(sz, ref.size * .75f, ref.size * 1.3f), .55f);
    float theta = lim(-ref.angle * .65f, -.14f, .14f);
    float c = cos(theta), s = sin(theta);
    float dx = lim((avg.x - ref.origin.x) * scale * .61f, -36, 36);
    float dy = lim((avg.y - ref.origin.y) * scale * .57f, -17, 16);
    float tx = 967 + dx;
    float ty = lim(516 - (jaw[8].y - avg.y) * scale, 307, 349) * .24f + 326 * .76f + dy;
    float jawBottom = ty + (s * (jaw[8].x - avg.x) + c * (jaw[8].y - avg.y)) * scale;
    float jawX = tx + (c * (jaw[8].x - avg.x) - s * (jaw[8].y - avg.y)) * scale;
    float shift[2];
    for (int k = 0; k < 2; k++) {
        float delta = 0;
        if (valid[k] > 0) {
            float center = shoulders[k] / valid[k];
            if (!ref.shoulderY[k])
                ref.shoulderY[k] = center;
            delta = lim((center - ref.shoulderY[k]) * scale, -20, 20) * lim(valid[k] / den * 1.6f);
        }
        shift[k] = .56f * delta + .24f * dy + (2 * k - 1) * lim((atan(ang) - ref.angle) * 28, -4, 4);
    }
    float neckY = .38f * dy + .28f * (shift[0] + shift[1]);
    dress(.80f * dx + .29f * (jawX - tx), neckY, shift[0], shift[1], .41f * dx);
    for (int y = 0; y < h; y++) {
        float row = 0;
        for (int x = 0; x < w; x++) {
            auto &p = input[y][x];
            row += p[2] * .24 + p[1] * .63 + p[0] * .13;
            light[y + 1][x + 1] = light[y][x + 1] + row;
        }
    }
    // Estimate the key/fill imbalance from smoothed cheek luminance.
    const float lumaL = blur(avg.x - sz * .27f, avg.y + sz * .29f, max(8, int(sz * .094f)));
    const float lumaR = blur(avg.x + sz * .27f, avg.y + sz * .29f, max(8, int(sz * .094f)));
    const float fill = ref.fill = mix(ref.fill, lim((lumaR - lumaL) / 85.f, -1.f, 1.f), j ? .17f : 1.f);
    for (int y = 0; y < 620; y++)
        for (int x = 660; x < 1270; x++) {
            float dx = (x - tx) / scale, dy = (y - ty) / scale;
            float u = avg.x + c * dx + s * dy, v = avg.y - s * dx + c * dy;
            if (y > 415) {
                float shade = smooth(432, 470, y) * smooth(jawBottom + 59, jawBottom - 15, y) *
                              smooth(126, 53, abs(x - jawX));
                for (auto &k : out[y][x])
                    k = byte1(k * (1 - .39 * shade));
            }
            if (u < 2 || u >= w - 2 || v < 1 || v >= h - 2)
                continue;
            int ix = u, iy = v;
            float rx = u - ix, ry = v - iy;
            int mx = int((u + .5f) * frame.mw / w), my = int((v + .5f) * frame.mh / h);
            float a = frame.matte[my * frame.mw + mx] / 255.f;
            if (a <= 0)
                continue;
            const float eye = avg.y + ang * (u - avg.x);
            float yd = (v - eye) * 282 / sz;
            float side = (u - avg.x) / (sz / 2);
            if (yd > 34) {
                float line = eye + .16f * sz;
                for (int k = 1; k < 17; k++)
                    if (u >= jaw[k].x && u < jaw[k - 1].x) {
                        line = mix(jaw[k].y, jaw[k - 1].y, (u - jaw[k].x) / (jaw[k - 1].x - jaw[k].x));
                        break;
                    }
                float er = smooth(.77, .99, abs(side));
                float outside = max(0.0f, abs(side) - .88f) * sz / 2;
                float ear = eye + .241f * sz - 2.8f * outside * outside / sz;
                float bottom = max(line - .011f * sz, ear);

                a *= smooth(bottom + 4 + er * 2, bottom - 5 - er * 2, v);
                if (a <= 0)
                    continue;
            }
            float rgb[3];
            for (int k = 0; k < 3; k++)
                rgb[k] = mix(mix(input[iy][ix][2 - k], input[iy][ix + 1][2 - k], rx),
                             mix(input[iy + 1][ix][2 - k], input[iy + 1][ix + 1][2 - k], rx), ry);
            float Y = .24 * rgb[0] + .63 * rgb[1] + .13 * rgb[2];
            // Reject pale fabric under the ears without cutting into the glasses or cheek.
            a *= 1 - smooth(41, 64, yd) * smooth(.82, 1, abs(side)) *
                         smooth(104, 154, Y) * smooth(40, 12, rgb[0] - rgb[2]);
            float surround = blur(ix, iy, int(sz * .125f));
            float micro = Y - blur(ix, iy, 2);
            float darker = lim((.5f - smooth(-.61f, .61f, side)) * fill + .5f);
            float skin = smooth(-190, -79, yd) * smooth(1.12, .78, abs(side));
            float shadow = smooth(32, 79, surround) * smooth(219, 92, surround);
            float lift = skin * shadow * (19 + abs(fill) * (12 + darker * 47)) * smooth(8, 82, Y);
            float bright = smooth(125, 247, Y) * 21;
            float target = Y + lift + micro * .19f - bright;
            if (yd > -130 && yd < 90 && abs(side) > .84) {
                float factor = smooth(.95, .18, a) * smooth(.84, 1.1, abs(side)) * smooth(25, 112, Y);
                target -= factor * 47;
            }
            float glow = (1 - smooth(-175, -78, yd)) * smooth(9, 56, Y) * .15;
            if (yd < -33) {
                float matte = smooth(203, 55, Y);
                float amount =
                    max(smooth(.93, .50, a), max(smooth(.98, 1.10, abs(side)), smooth(-177, -227, yd))) *
                    smooth(-33, -80, yd);
                a = mix(a, min(a, matte), amount);
                target = target - (1 - a) * .45 * Y;
            }
            for (int k = 0; k < 3; k++) {
                float value = target + (rgb[k] - Y) * (1.01 + .11 * skin) +
                              skin * (k == 0   ? 5
                                      : k == 1 ? -1.4
                                               : -5) +
                              glow * (k == 0   ? 42
                                      : k == 2 ? -10
                                               : 9);
                out[y][x][k] = byte1(mix(out[y][x][k], value, a));
            }
        }
}

} // namespace
int main(int argc, char **argv) {
    if (argc != 3)
        return 2;
    int count = atoi(argv[2]);
    if (count < 1 || count > 18030)
        return 2;
    FILE *bg = fopen(argv[1], "rb");
    if (!bg || fread(plate, 1, sizeof(plate), bg) != sizeof(plate))
        return 2;
    fclose(bg);
    cleanStage();
    vector<Face> poses;
    deque<unique_ptr<Frame>> queue;
    Calibration ref;
    for (int j = 0; j < count; j++) {
        // Six frames of look-ahead, irrespective of clip length.
        while (int(poses.size()) < min(count, j + 7)) {
            auto next = make_unique<Frame>();
            if (!readFrame(*next))
                return 3;
            poses.push_back(next->face);
            queue.push_back(std::move(next));
        }
        compose(*queue.front(), poses, j, ref);
        queue.pop_front();
        if (fwrite(out, 1, sizeof(out), stdout) != sizeof(out))
            return 2;
    }
    return 0;
}
