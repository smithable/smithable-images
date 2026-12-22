# The heavy picture work (scripts/picture-box.mjs) for a computer with an NVIDIA card: README.md, "On the computer
# with the NVIDIA card". Every part is pinned by version and checksum. Build it with build.sh, which sends Docker the
# few files it needs and no picture. It is built and kept locally, not published.
FROM python:3.13-slim-trixie@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 AS models
WORKDIR /work
COPY docker/pictures/requirements-export.txt docker/pictures/export_realesrgan.py docker/pictures/fetch.py ./
RUN pip install --no-cache-dir --no-deps --require-hashes -r requirements-export.txt
RUN mkdir /models \
  && python fetch.py 4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1 https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth x4plus.pth \
  && python export_realesrgan.py x4plus.pth /models/realesrgan-x4plus.onnx
RUN python fetch.py 5600024376f572a557870a5eb0afb1e5961636bef4e1e22132025467d0f03333 https://huggingface.co/onnx-community/BiRefNet_lite-ONNX/resolve/de15b22ba131738a16dff04aab8bdf8dc32e3ac1/onnx/model.onnx /models/birefnet-lite.onnx

FROM python:3.13-slim-trixie@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 AS cuda
WORKDIR /work
COPY docker/pictures/requirements-cuda.txt docker/pictures/fetch.py ./
RUN pip install --no-cache-dir --no-deps --require-hashes --target wheels -r requirements-cuda.txt \
  && mkdir /cuda && find wheels -name '*.so*' -type f -exec mv -t /cuda {} +
# ONNX Runtime's own CUDA part, which its npm package would otherwise fetch unchecked while installing.
RUN python fetch.py cfb5315b87f812d8d91194075eb4aab3cbfd97a932f2b56c9bfa41e36087c4a2 https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime.gpu.linux/1.31.1/microsoft.ml.onnxruntime.gpu.linux.1.31.1.nupkg gpu.zip \
  && python -m zipfile -e gpu.zip gpu && mkdir /provider \
  && mv gpu/runtimes/linux-x64/native/libonnxruntime_providers_cuda.so gpu/runtimes/linux-x64/native/libonnxruntime_providers_shared.so /provider/

FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS packages
WORKDIR /app
RUN npm install --global pnpm@12.30.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --config.node-linker=hoisted \
  && cd node_modules/onnxruntime-node/bin/napi-v6 && rm -rf darwin win32 linux/arm64
COPY --from=cuda /provider/ node_modules/onnxruntime-node/bin/napi-v6/linux/x64/

FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7
ENV LD_LIBRARY_PATH=/opt/cuda NVIDIA_VISIBLE_DEVICES=all NVIDIA_DRIVER_CAPABILITIES=compute,utility
WORKDIR /app
COPY --from=cuda /cuda/ /opt/cuda/
COPY --from=models /models/ /opt/models/
COPY --from=packages /app/ ./
COPY scripts/picture-box.mjs scripts/onnx.mjs scripts/upscale.mjs scripts/upscale-weekly.mjs scripts/cutout.mjs scripts/image-provenance.mjs scripts/
# The commit the scripts are from; every result line carries it.
ARG REVISION=unknown
ENV PICTURES_REVISION=$REVISION
USER node
ENTRYPOINT ["node", "/app/scripts/picture-box.mjs"]
