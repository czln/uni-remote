#pragma once

#include <cstdint>
#include <memory>

namespace ur::win {

struct DecodedFrame;

// Decoder-thread only. A positive result means the luma plane has detail.
// The user still has to verify the displayed login surface before input.
class LoginDetailWin final {
public:
    LoginDetailWin() noexcept;
    ~LoginDetailWin();
    LoginDetailWin(const LoginDetailWin &) = delete;
    LoginDetailWin &operator=(const LoginDetailWin &) = delete;

    bool hasDetail(const DecodedFrame &frame, uint32_t width, uint32_t height) noexcept;

private:
    struct State;
    std::unique_ptr<State> state_;
};

} // namespace ur::win
