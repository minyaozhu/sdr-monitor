// SPDX-License-Identifier: GPL-3.0-or-later
// welle.io's DAB / DAB+ receiver as a small library for sdrapp/dab_dec.py: IQ at 2.048 MS/s in, one ensemble's stations,
// and the sound, text and pictures of the one being played, out. Built by setup.sh from tools/welle.io's backend.
#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include "json.hpp"
#include "radio-receiver.h"

// 'A': u8 subchannel, u32 rate, stereo int16.  'P': u8 subchannel, u32 kind (1 JPEG, 3 PNG), the file.  'J': JSON, what poll()
// says or {"sub", "text"}. Called from the decoder's threads and from dab_poll.
using callback_t = void (*)(char kind, const uint8_t* data, size_t n);

namespace {
struct Input : InputInterface {
    explicit Input(size_t size) : ring(size) {}
    std::vector<DSPCOMPLEX> ring;
    size_t head = 0, held = 0;
    bool open = true;
    std::mutex m;
    std::condition_variable more, room;

    void feed(const DSPCOMPLEX* x, size_t n) {
        std::unique_lock<std::mutex> l(m);
        while (n && open) {
            room.wait(l, [&] { return held < ring.size() || !open; });
            const size_t k = std::min(n, ring.size() - held);
            for (size_t i = 0; i < k; i++) ring[(head + held + i) % ring.size()] = x[i];
            held += k; x += k; n -= k;
            more.notify_one();
        }
    }
    void close() { std::lock_guard<std::mutex> l(m); open = false; more.notify_all(); room.notify_all(); }
    int32_t getSamples(DSPCOMPLEX* v, int32_t n) override {
        std::lock_guard<std::mutex> l(m);
        n = std::min<int32_t>(n, held);
        for (int32_t i = 0; i < n; i++) v[i] = ring[(head + i) % ring.size()];
        head = (head + n) % ring.size(); held -= n;
        room.notify_one();
        return n;
    }
    // The receiver asks this in a busy loop when it wants more than there is: wait here for some instead
    int32_t getSamplesToRead() override {
        std::unique_lock<std::mutex> l(m);
        if (held < 4096 && open) more.wait_for(l, std::chrono::milliseconds(10));
        return held;
    }
    bool is_ok() override { std::lock_guard<std::mutex> l(m); return open || held >= 4096; }
    void setFrequency(int) override {}
    int getFrequency() const override { return 0; }
    bool restart() override { return true; }
    void stop() override {}
    void reset() override {}
    std::vector<DSPCOMPLEX> getSpectrumSamples(int) override { return {}; }
    float setGain(int) override { return 0; }
    float getGain() const override { return 0; }
    int getGainCount() override { return 0; }
    void setAgc(bool) override {}
    std::string getDescription() override { return "sdrapp"; }
};

std::string trimmed(std::string s) {
    const auto a = s.find_first_not_of(' '), b = s.find_last_not_of(' ');
    return a == std::string::npos ? "" : s.substr(a, b - a + 1);
}

void say(callback_t out, const nlohmann::json& j) {
    const std::string s = j.dump();
    out('J', reinterpret_cast<const uint8_t*>(s.data()), s.size());
}

// One station's sound, named by its subchannel: stations that carry the same program at times share one
struct Programme : ProgrammeHandlerInterface {
    Programme(callback_t cb, int sub) : out(cb), sub(sub) {}
    void send(char kind, uint32_t x, const void* data, size_t n) {
        std::vector<uint8_t> b(5 + n);
        b[0] = sub;
        std::memcpy(b.data() + 1, &x, 4);
        std::memcpy(b.data() + 5, data, n);
        out(kind, b.data(), b.size());
    }
    void onNewAudio(std::vector<int16_t>&& x, int rate, const std::string&) override { send('A', rate, x.data(), 2 * x.size()); }
    void onNewDynamicLabel(const std::string& x) override { say(out, {{"sub", sub}, {"text", trimmed(x)}}); }
    void onMOT(const mot_file_t& f) override {
        if (f.content_sub_type == 1 || f.content_sub_type == 3) send('P', f.content_sub_type, f.data.data(), f.data.size());
    }
    void onFrameErrors(int) override {}
    void onRsErrors(bool, int) override {}
    void onAacErrors(int) override {}
    void onPADLengthError(size_t, size_t) override {}
    callback_t out;
    const int sub;
    uint32_t sid = 0;                                               // the station it was started for; 0: not running
};

struct Dab : RadioControllerInterface {
    explicit Dab(callback_t cb) : out(cb), input(2048000 / 2) {
        RadioReceiverOptions o;
        o.demodulationMethod = DemodulationMethod::Coherent;        // a fixed antenna: up to 2 dB more sensitive
        rx = std::make_unique<RadioReceiver>(*this, input, o);
        rx->restart(false);
    }
    ~Dab() { input.close(); rx->stop(); rx.reset(); }

    void play(const uint32_t* sids, size_t n) { std::lock_guard<std::mutex> l(m); wanted.assign(sids, sids + n); }

    // Several times a second, from one thread: what the ensemble has now, and the stations asked for once they are known
    void poll() {
        nlohmann::json l = nlohmann::json::array();
        std::map<int, uint32_t> want;
        std::vector<uint32_t> sids;
        { std::lock_guard<std::mutex> g(m); sids = wanted; }
        for (const auto& s : rx->getServiceList()) {
            const std::string name = trimmed(s.serviceLabel.utf8_label());
            if (name.empty()) continue;                             // announced, its name still to come
            for (const auto& c : rx->getComponents(s)) {
                if (c.transportMode() != TransportMode::Audio) continue;
                const auto sub = rx->getSubchannel(c);
                if (!sub.valid()) break;
                l.push_back({{"sid", s.serviceId}, {"name", name}, {"type", s.programType ? DABConstants::getProgramTypeName(s.programType) : ""},
                             {"kbps", sub.bitrate()}, {"plus", c.audioType() == AudioServiceComponentType::DABPlus}, {"sub", sub.subChId}});
                if (std::find(sids.begin(), sids.end(), s.serviceId) != sids.end()) want.emplace(sub.subChId, s.serviceId);
                break;
            }
        }
        for (auto& [sub, p] : programmes)
            if (p->sid && !want.count(sub) && rx->removeServiceToDecode(rx->getService(p->sid))) p->sid = 0;
        for (const auto& [sub, sid] : want) {
            auto& p = programmes[sub];
            if (!p) p = std::make_unique<Programme>(out, sub);
            if (!p->sid && rx->addServiceToDecode(*p, "", rx->getService(sid))) p->sid = sid;
        }
        say(out, {{"ensemble", trimmed(rx->getEnsembleLabel().utf8_label())}, {"eid", rx->getEnsembleId()}, {"announced", rx->getAnnouncedServiceCount()},
                  {"stations", l}, {"sync", sync.load()}, {"snr", std::round(snr.load())}});
    }

    void onSNR(float x) override { snr = x; }
    void onSyncChange(char x) override { sync = x != 0; }
    void onFrequencyCorrectorChange(int, int) override {}
    void onSignalPresence(bool) override {}
    void onServiceDetected(uint32_t) override {}
    void onNewEnsemble(uint16_t) override {}
    void onSetEnsembleLabel(DabLabel&) override {}
    void onDateTimeUpdate(const dab_date_time_t&) override {}
    void onFIBDecodeSuccess(bool, const uint8_t*) override {}
    void onNewImpulseResponse(std::vector<float>&&) override {}
    void onConstellationPoints(std::vector<DSPCOMPLEX>&&) override {}
    void onNewNullSymbol(std::vector<DSPCOMPLEX>&&) override {}
    void onTIIMeasurement(tii_measurement_t&&) override {}
    void onMessage(message_level_t, const std::string&, const std::string&) override {}

    callback_t out;
    Input input;
    std::map<int, std::unique_ptr<Programme>> programmes;           // by subchannel; before rx, whose threads use them
    std::unique_ptr<RadioReceiver> rx;
    std::atomic<bool> sync{false};
    std::atomic<float> snr{0};
    std::mutex m;
    std::vector<uint32_t> wanted;
};
}

extern "C" {
Dab* dab_open(callback_t cb) { return new Dab(cb); }
void dab_feed(Dab* d, const float* iq, size_t n) { d->input.feed(reinterpret_cast<const DSPCOMPLEX*>(iq), n); }
void dab_play(Dab* d, const uint32_t* sids, size_t n) { d->play(sids, n); }
void dab_poll(Dab* d) { d->poll(); }
void dab_close(Dab* d) { delete d; }
}
