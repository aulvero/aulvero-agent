#!/usr/bin/env python3
"""Make an Aulvero checkpoint runnable by the `aulvero` agent (Transformers.js / ONNX Runtime).

    python scripts/export_onnx.py <checkpoint-dir> <out-dir> [--q4]

<checkpoint-dir> is a Hugging Face folder from training (config.json, model.safetensors,
tokenizer files). <out-dir> gets the layout the agent and Transformers.js expect, ready to upload
next to the safetensors in the model's Hugging Face repo:

    config.json  generation_config.json  tokenizer.json  tokenizer_config.json  chat_template.jinja
    onnx/model.onnx            full precision (fp32)
    onnx/model_quantized.onnx  8-bit weights (q8): about 4x smaller, slightly less accurate
    onnx/model_q4.onnx         4-bit weights (with --q4)

It also makes the tokenizer config readable by transformers 4.x and Transformers.js
(transformers 5 writes "TokenizersBackend" and a list for extra_special_tokens).

Needs: pip install "optimum[onnxruntime]" onnxruntime   (and onnx-ir for --q4)
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

TOKENIZER_FILES = ["tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "chat_template.jinja"]
CONFIG_FILES = ["config.json", "generation_config.json"]
CONTEXT = 2048


def fix_tokenizer_config(folder: Path) -> None:
    path = folder / "tokenizer_config.json"
    cfg = json.loads(path.read_text())
    if cfg.get("tokenizer_class") in (None, "TokenizersBackend"):
        cfg["tokenizer_class"] = "PreTrainedTokenizerFast"
    extra = cfg.pop("extra_special_tokens", None)
    if isinstance(extra, list):
        merged = list(dict.fromkeys([*cfg.get("additional_special_tokens", []), *extra]))
        cfg["additional_special_tokens"] = merged
    elif isinstance(extra, dict):
        cfg["extra_special_tokens"] = extra  # the 4.x format already
    cfg.pop("backend", None)
    cfg["model_max_length"] = CONTEXT
    template = folder / "chat_template.jinja"
    if template.exists() and "chat_template" not in cfg:
        cfg["chat_template"] = template.read_text()  # Transformers.js reads it from here
    path.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n")


def run(cmd: list[str]) -> None:
    print("$", " ".join(cmd), flush=True)
    subprocess.run(cmd, check=True)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("checkpoint", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--q4", action="store_true", help="also write a 4-bit model")
    args = ap.parse_args()

    src: Path = args.checkpoint.resolve()
    out: Path = args.out.resolve()
    if not (src / "config.json").exists():
        sys.exit(f"{src} has no config.json: give the folder of a Hugging Face checkpoint")
    (out / "onnx").mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory() as tmp_dir:
        tmp = Path(tmp_dir)
        model = tmp / "model"
        shutil.copytree(src, model)
        fix_tokenizer_config(model)

        exported = tmp / "onnx"
        run([sys.executable, "-m", "optimum.exporters.onnx", "--model", str(model), "--task", "text-generation-with-past", str(exported)])

        for name in ["model.onnx", "model.onnx_data"]:
            if (exported / name).exists():
                shutil.copy2(exported / name, out / "onnx" / name)
        for name in CONFIG_FILES + TOKENIZER_FILES:
            if (model / name).exists():
                shutil.copy2(model / name, out / name)

    fp32 = out / "onnx" / "model.onnx"
    from onnxruntime.quantization import QuantType, quantize_dynamic

    print("quantizing to 8 bits…", flush=True)
    quantize_dynamic(str(fp32), str(out / "onnx" / "model_quantized.onnx"), weight_type=QuantType.QInt8, per_channel=True)

    if args.q4:
        import onnx

        try:
            from onnxruntime.quantization.matmul_nbits_quantizer import MatMulNBitsQuantizer
        except ImportError as err:
            sys.exit(f"4-bit export needs one more package ({err.name}): pip install onnx-ir")

        print("quantizing to 4 bits…", flush=True)
        q = MatMulNBitsQuantizer(onnx.load(str(fp32)), block_size=32, is_symmetric=True)
        q.process()
        q.model.save_model_to_file(str(out / "onnx" / "model_q4.onnx"), use_external_data_format=False)

    # Big models are saved with their weights in model.onnx_data (ONNX files are limited to 2 GB).
    if (out / "onnx" / "model.onnx_data").exists():
        cfg_path = out / "config.json"
        cfg = json.loads(cfg_path.read_text())
        cfg.setdefault("transformers.js_config", {})["use_external_data_format"] = {"model.onnx": 1}
        cfg_path.write_text(json.dumps(cfg, indent=2) + "\n")

    for f in sorted((out / "onnx").iterdir()):
        print(f"  {f.relative_to(out)}  {f.stat().st_size / 1e6:.0f} MB")
    print(f"done: {out}\ntest it: aulvero --model {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
