from functools import lru_cache
import base64
import json
import sys

import torch
from PIL import Image
from transformers import AutoModel, AutoProcessor

model_id = sys.argv[1]
if torch.cuda.is_available():
    device = "cuda"
elif torch.backends.mps.is_available():
    device = "mps"
else:
    device = "cpu"
dtype = torch.float32 if device == "cpu" else torch.float16
print(f"SigLIP: loading on {device} ({dtype})", file=sys.stderr, flush=True)
processor = AutoProcessor.from_pretrained(model_id, use_fast=False)
model = AutoModel.from_pretrained(model_id, dtype=dtype, low_cpu_mem_usage=True).eval().to(device)
print(json.dumps({"ready": True}), flush=True)


def encode(features):
    vector = torch.nn.functional.normalize(features.float(), dim=-1)
    if not torch.isfinite(vector).all():
        raise ValueError("Model returned a non-finite embedding")
    return base64.b64encode(vector.cpu().numpy().astype("<f4").tobytes()).decode("ascii")


@lru_cache(maxsize=16)
def text_vector(query):
    inputs = processor(text=[query.lower()], padding="max_length", max_length=64,
                       truncation=True, return_tensors="pt").to(device)
    return encode(model.get_text_features(**inputs))


with torch.inference_mode():
    for line in sys.stdin:
        try:
            request = json.loads(line)
            if "image" in request:
                with Image.open(request["image"]) as photo:
                    inputs = processor(images=photo.convert("RGB"), return_tensors="pt")
                vector = encode(model.get_image_features(pixel_values=inputs.pixel_values.to(device, dtype)))
            else:
                vector = text_vector(request["text"])
            response = {"vector": vector}
        except Exception as error:
            response = {"error": str(error)}
        print(json.dumps(response), flush=True)
