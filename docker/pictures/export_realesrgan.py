"""Real-ESRGAN's published x4plus weights as ONNX, for a tile of any size (scripts/onnx.mjs gives it its tiles).

The network is RRDBNet as Real-ESRGAN defines it (BSD-3-Clause): 23 blocks of three dense blocks.
"""
import sys

import torch
from torch import nn
from torch.nn import functional as F


class Dense(nn.Module):
    def __init__(self, feat=64, grow=32):
        super().__init__()
        for i in range(5):
            setattr(self, f"conv{i + 1}", nn.Conv2d(feat + i * grow, grow if i < 4 else feat, 3, 1, 1))

    def forward(self, x):
        seen = [x]
        for i in range(4):
            seen.append(F.leaky_relu(getattr(self, f"conv{i + 1}")(torch.cat(seen, 1)), 0.2))
        return self.conv5(torch.cat(seen, 1)) * 0.2 + x


class Block(nn.Module):
    def __init__(self):
        super().__init__()
        self.rdb1, self.rdb2, self.rdb3 = Dense(), Dense(), Dense()

    def forward(self, x):
        return self.rdb3(self.rdb2(self.rdb1(x))) * 0.2 + x


class RRDBNet(nn.Module):
    def __init__(self):
        super().__init__()
        self.conv_first = nn.Conv2d(3, 64, 3, 1, 1)
        self.body = nn.Sequential(*[Block() for _ in range(23)])
        for name in ("conv_body", "conv_up1", "conv_up2", "conv_hr"):
            setattr(self, name, nn.Conv2d(64, 64, 3, 1, 1))
        self.conv_last = nn.Conv2d(64, 3, 3, 1, 1)

    def forward(self, x):
        x = self.conv_first(x)
        x = x + self.conv_body(self.body(x))
        for conv in (self.conv_up1, self.conv_up2):
            x = F.leaky_relu(conv(F.interpolate(x, scale_factor=2, mode="nearest")), 0.2)
        return self.conv_last(F.leaky_relu(self.conv_hr(x), 0.2))


source, target = sys.argv[1:]
model = RRDBNet()
model.load_state_dict(torch.load(source, map_location="cpu", weights_only=True)["params_ema"], strict=True)
model.eval()
# Traced on a small tile, which keeps the export within a few GB of memory.
sides = {2: "height", 3: "width"}
with torch.no_grad():
    torch.onnx.export(
        model, (torch.zeros(1, 3, 64, 64),), target, input_names=["image"], output_names=["enlarged"],
        dynamic_axes={"image": sides, "enlarged": sides}, opset_version=17, dynamo=False,
    )
