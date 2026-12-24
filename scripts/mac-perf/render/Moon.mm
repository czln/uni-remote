#include "vt_metal.mm"
VTBaseRenderer::VTBaseRenderer(IFFmpegRenderer::RendererType t)
  : IFFmpegRenderer(t),m_HdrMetadataChanged(false),m_MasteringDisplayColorVolume(nullptr),m_ContentLightLevelInfo(nullptr) {}
VTBaseRenderer::~VTBaseRenderer() = default;
bool VTBaseRenderer::isAppleSilicon() { return true; }
bool VTBaseRenderer::checkDecoderCapabilities(id<MTLDevice> device,PDECODER_PARAMETERS params) { return true; }
void VTBaseRenderer::setHdrMode(bool enabled) {}

extern "C" void displayed(uint64_t index,double time);
extern "C" void observeTexture(uint32_t width,uint32_t height);
namespace {
class Probe final : public VTMetalRenderer {
public:
    Probe() : VTMetalRenderer(true) {}
    void renderFrameIntoDrawable(AVFrame *frame,id<CAMetalDrawable> drawable) override {
        id<MTLTexture> texture=drawable.texture;
        observeTexture(uint32_t(texture.width),uint32_t(texture.height));
        const auto index=frame->pts;
        [drawable addPresentedHandler:^(id<MTLDrawable> item) {displayed(index,item.presentedTime);}];
        VTMetalRenderer::renderFrameIntoDrawable(frame,drawable);
    }
};
std::unique_ptr<Probe> renderer;
}
extern "C" bool startMoon(SDL_Window *window,int fps,bool sync) {
    renderer=std::make_unique<Probe>();
    TestParameters params{window,fps,1,false,sync};
    return renderer->initialize(&params);
}
extern "C" void renderMoon(CVPixelBufferRef image,uint64_t index) {
    AVFrame *frame=av_frame_alloc();
    frame->format=AV_PIX_FMT_VIDEOTOOLBOX;
    frame->width=(int)CVPixelBufferGetWidth(image);
    frame->height=(int)CVPixelBufferGetHeight(image);
    frame->colorspace=AVCOL_SPC_BT709;
    frame->color_range=AVCOL_RANGE_MPEG;
    frame->color_primaries=AVCOL_PRI_BT709;
    frame->color_trc=AVCOL_TRC_BT709;
    frame->chroma_location=AVCHROMA_LOC_LEFT;
    frame->data[3]=(uint8_t*)image;
    frame->buf[0]=av_buffer_create((uint8_t*)image,1,[](void* ctx,uint8_t*){
        CVPixelBufferRelease((CVPixelBufferRef)ctx);
    },CVPixelBufferRetain(image),0);
    // The pixel buffer has already been produced. Supply only the software
    // format metadata the renderer consumes, without creating a second decoder.
    frame->hw_frames_ctx=av_buffer_allocz(sizeof(AVHWFramesContext));
    ((AVHWFramesContext*)frame->hw_frames_ctx->data)->sw_format=AV_PIX_FMT_NV12;
    frame->pts=index;
    renderer->renderFrame(frame);
    av_frame_free(&frame);
}
extern "C" void stopMoon() { renderer.reset(); }
