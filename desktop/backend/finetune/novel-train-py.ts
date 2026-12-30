// 训练脚本模板：把 train-novel 的 train_sft.py / train_cpt.py 裁剪成独立可执行的 Python 脚本，
// 启动时写到运行目录，由 pixi（train-novel 环境）或指定 python 执行。
// 关键约束与上游一致：bf16 LoRA（禁止改回 4bit QLoRA）、seq 6144、completion_only_loss、
// 超长样本丢弃不截断、每 1/8 步存断点并验证、验证 loss 连续两次不降早停并回最低一版。

export const NOVEL_SFT_SCRIPT = String.raw`"""MoE 小说文风 SFT（train-novel 规范）：Unsloth bf16 LoRA，整章 4000-6500 字，completion_only_loss。"""
from __future__ import annotations

import argparse
import dataclasses
import json
import math
import time
from pathlib import Path

OWN_KEYS = {
    "model_name", "max_seq_length", "load_in_4bit", "load_in_16bit", "lora_rank", "lora_alpha",
    "lora_dropout", "lora_target_modules", "use_rslora", "train_file", "eval_file", "early_stopping_patience",
}
SFT_DEFAULTS = {
    "optim": "adamw_8bit",
    "max_grad_norm": 1.0,
    "per_device_eval_batch_size": 1,
    "dataset_num_proc": 1,
    "dataloader_num_workers": 0,
    "report_to": "none",
}
NO_THINKING = {"enable_thinking": False}
ALLOWED_MODELS = {"unsloth/Qwen3.5-4B", "unsloth/Qwen3.5-9B"}


def log_status(output_dir, state, detail, **extra):
    payload = {"state": state, "detail": detail, "updated": time.time()}
    payload.update(extra)
    try:
        out = Path(output_dir)
        out.mkdir(parents=True, exist_ok=True)
        (out / "run_status.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    except OSError:
        pass


def sft_overrides(cfg):
    from trl import SFTConfig

    known = {field.name for field in dataclasses.fields(SFTConfig)}
    passthrough = {key: value for key, value in cfg.items() if key not in OWN_KEYS}
    if "warmup_ratio" in passthrough:
        passthrough.setdefault("warmup_steps", passthrough.pop("warmup_ratio"))
    unknown = sorted(set(passthrough) - known)
    if unknown:
        raise SystemExit("配置里有 SFTConfig 不认识的字段：" + "、".join(unknown))
    if (passthrough.get("max_steps") or 0) <= 0:
        passthrough["max_steps"] = -1
    return {**SFT_DEFAULTS, **passthrough}


def to_prompt_completion(row):
    prompt = [
        {"role": "system", "content": row["instruction"]},
        {"role": "user", "content": row["input"]},
    ]
    return {
        "prompt": prompt,
        "completion": [{"role": "assistant", "content": row["output"]}],
        "chat_template_kwargs": NO_THINKING,
    }


def load_split(path):
    from datasets import load_dataset

    p = Path(path)
    if not p.exists() or p.stat().st_size == 0:
        return None
    ds = load_dataset("json", data_files=str(p), split="train")
    if len(ds) == 0:
        return None
    return ds.map(to_prompt_completion, remove_columns=ds.column_names)


def checkpoint_interval(total_steps):
    return max(10, math.ceil(total_steps / 8))


def check_response_mask(trainer):
    row = trainer.train_dataset[0]
    if "labels" in row:
        keep = [token != -100 for token in row["labels"]]
    elif "completion_mask" in row:
        keep = [bool(flag) for flag in row["completion_mask"]]
    else:
        raise SystemExit("训练集里既没有 labels 也没有 completion_mask，回答掩码没有生效。")
    kept = sum(keep)
    print("掩码检查：保留回答 token %d，掩掉前文 token %d" % (kept, len(keep) - kept), flush=True)
    if kept < 8:
        raise SystemExit("回答掩码几乎没留下 token。先不要开训，检查对话模板是否匹配。")


def attach_metrics(trainer, path):
    from transformers import TrainerCallback

    class JsonlLogCallback(TrainerCallback):
        def on_log(self, args, state, control, logs=None, **kwargs):
            if not logs:
                return
            row = {"step": int(state.global_step), "epoch": state.epoch, "time": time.time()}
            for key, value in logs.items():
                if isinstance(value, (int, float)) and key != "epoch":
                    row[key] = value
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(row, ensure_ascii=False) + "\n")

    trainer.add_callback(JsonlLogCallback())


def text_tokenizer(tokenizer):
    inner = getattr(tokenizer, "tokenizer", None)
    if inner is not None and hasattr(inner, "apply_chat_template"):
        return inner
    return tokenizer


def write_preview(model, tokenizer, example, output_dir, max_seq_length):
    import torch
    from unsloth import FastLanguageModel

    FastLanguageModel.for_inference(model)
    tok = text_tokenizer(tokenizer)
    if tok.pad_token is None:
        tok.pad_token = tok.eos_token
    messages = [
        {"role": "system", "content": example["instruction"]},
        {"role": "user", "content": example["input"]},
    ]
    try:
        prompt = tok.apply_chat_template(messages, tokenize=False, add_generation_prompt=True, enable_thinking=False)
    except TypeError:
        prompt = tok.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
    encoded = tok(prompt, return_tensors="pt", truncation=True, max_length=max_seq_length, add_special_tokens=False)
    device = next(model.parameters()).device
    inputs = {k: v.to(device) for k, v in encoded.items() if k in {"input_ids", "attention_mask"}}
    with torch.no_grad():
        generated = model.generate(
            **inputs,
            max_new_tokens=1200,
            do_sample=True,
            temperature=0.85,
            top_p=0.9,
            repetition_penalty=1.08,
            pad_token_id=tok.pad_token_id,
            eos_token_id=tok.eos_token_id,
        )
    text = tok.decode(generated[0][inputs["input_ids"].shape[1]:], skip_special_tokens=True)
    preview = Path(output_dir) / "sample_preview.txt"
    preview.write_text(
        "【指令】\n" + example["instruction"] + "\n\n【输入】\n" + example["input"]
        + "\n\n【模型续写】\n" + text + "\n\n【原文】\n" + example["output"] + "\n",
        encoding="utf-8",
    )
    print("写了一段续写预览：%s" % preview, flush=True)


def train(config_path, resume):
    cfg = json.loads(Path(config_path).read_text(encoding="utf-8"))
    train_path = Path(cfg["train_file"])
    eval_path = Path(cfg["eval_file"])
    output_dir = Path(cfg["output_dir"])
    output_dir.mkdir(parents=True, exist_ok=True)
    if not train_path.exists():
        raise SystemExit("找不到训练集 %s" % train_path)
    if cfg.get("model_name") not in ALLOWED_MODELS:
        raise SystemExit("只支持 " + "、".join(sorted(ALLOWED_MODELS)))
    if cfg.get("load_in_4bit") or not cfg.get("load_in_16bit", True):
        raise SystemExit("Qwen3.5 使用 bf16 LoRA，不要改回 4bit QLoRA。")
    sft_overrides(cfg)

    import torch
    from unsloth import FastLanguageModel
    from trl import SFTConfig, SFTTrainer

    use_bf16 = torch.cuda.is_bf16_supported()
    log_status(output_dir, "running", "正在把 %s 载入显存" % cfg["model_name"])
    print("模型 %s  bf16 %s  seq %s  rank %s" % (cfg["model_name"], use_bf16, cfg["max_seq_length"], cfg["lora_rank"]), flush=True)
    model, tokenizer = FastLanguageModel.from_pretrained(
        model_name=cfg["model_name"],
        max_seq_length=cfg["max_seq_length"],
        load_in_4bit=False,
        load_in_16bit=True,
        dtype=None,
    )
    model = FastLanguageModel.get_peft_model(
        model,
        r=cfg["lora_rank"],
        target_modules=cfg.get("lora_target_modules"),
        finetune_vision_layers=False,
        finetune_language_layers=True,
        finetune_attention_modules=True,
        finetune_mlp_modules=True,
        lora_alpha=cfg["lora_alpha"],
        lora_dropout=cfg["lora_dropout"],
        bias="none",
        use_gradient_checkpointing="unsloth",
        random_state=cfg["seed"],
        use_rslora=cfg.get("use_rslora", False),
        loftq_config=None,
    )
    model.print_trainable_parameters()
    text_tok = text_tokenizer(tokenizer)
    if text_tok.pad_token is None:
        text_tok.pad_token = text_tok.eos_token

    raw_preview = json.loads(train_path.read_text(encoding="utf-8").splitlines()[0])
    if eval_path.exists() and eval_path.stat().st_size > 0:
        raw_preview = json.loads(eval_path.read_text(encoding="utf-8").splitlines()[0])
    train_ds = load_split(train_path)
    if train_ds is None:
        raise SystemExit("训练集 %s 是空的。" % train_path)
    eval_ds = load_split(eval_path)

    seq = int(cfg["max_seq_length"])

    def fits(row):
        encoded = text_tok.apply_chat_template(row["prompt"] + row["completion"], tokenize=True, return_dict=True, **row["chat_template_kwargs"])
        return len(encoded["input_ids"]) <= seq

    before = len(train_ds)
    train_ds = train_ds.filter(fits)
    if eval_ds is not None:
        eval_ds = eval_ds.filter(fits)
        if len(eval_ds) == 0:
            eval_ds = None
    if len(train_ds) < before:
        print("去掉 %d 条超过 %d token 的样本，截断会切掉章末。" % (before - len(train_ds), seq), flush=True)
    if len(train_ds) == 0:
        raise SystemExit("所有样本都超过 %d token。调大序列长度，或把前情切短。" % seq)

    overrides = sft_overrides(cfg)
    has_eval = eval_ds is not None
    accumulation = max(1, int(overrides.get("gradient_accumulation_steps", 1)))
    batch = max(1, int(overrides.get("per_device_train_batch_size", 1)))
    total_steps = math.ceil(len(train_ds) / (batch * accumulation)) * math.ceil(overrides.get("num_train_epochs", 1))
    if overrides["max_steps"] > 0:
        total_steps = min(total_steps, overrides["max_steps"])
    interval = checkpoint_interval(total_steps)
    patience = int(cfg.get("early_stopping_patience") or 0) if has_eval else 0
    print("约 %d 步，每 %d 步存断点%s" % (total_steps, interval, "并验证" if has_eval else ""), flush=True)
    args = SFTConfig(
        **{
            **overrides,
            "output_dir": str(output_dir),
            "max_length": None,
            "packing": False,
            "completion_only_loss": True,
            "bf16": use_bf16,
            "fp16": not use_bf16,
            "logging_steps": max(1, min(int(overrides.get("logging_steps", 10)), max(1, total_steps // 40))),
            "eval_strategy": "steps" if has_eval else "no",
            "eval_steps": interval if has_eval else None,
            "save_strategy": "steps",
            "save_steps": interval,
            "load_best_model_at_end": patience > 0,
            "metric_for_best_model": "eval_loss" if patience > 0 else None,
            "greater_is_better": False if patience > 0 else None,
        }
    )
    trainer = SFTTrainer(model=model, args=args, train_dataset=train_ds, eval_dataset=eval_ds, processing_class=tokenizer)
    check_response_mask(trainer)
    attach_metrics(trainer, output_dir / "metrics.jsonl")
    if patience > 0:
        from transformers import EarlyStoppingCallback

        trainer.add_callback(EarlyStoppingCallback(early_stopping_patience=patience))
    log_status(output_dir, "running", "训练开始", step=0, total=total_steps)
    trainer.train(resume_from_checkpoint=resume)
    state = trainer.state
    finished = int(state.global_step or 0)
    planned = int(state.max_steps or total_steps)
    detail = "跑完 %d 步" % finished
    if patience > 0 and finished < planned:
        detail = "验证 loss 连续 %d 次没有变好，第 %d 步提前停下" % (patience, finished)
    print(detail, flush=True)
    log_status(output_dir, "running", "正在保存 LoRA", step=finished, total=planned)
    adapter_dir = output_dir / "lora"
    model.save_pretrained(str(adapter_dir))
    tokenizer.save_pretrained(str(adapter_dir))
    print("LoRA 已保存到 %s" % adapter_dir, flush=True)
    try:
        write_preview(model, tokenizer, raw_preview, output_dir, cfg["max_seq_length"])
    except Exception as exc:
        print("训练已完成。续写预览跳过：%s" % exc, flush=True)
    log_status(output_dir, "done", detail, step=finished, total=planned)


def main():
    parser = argparse.ArgumentParser(description="MoE 小说文风 SFT（Unsloth bf16 LoRA）")
    parser.add_argument("--config", required=True)
    parser.add_argument("--resume", default=None)
    args = parser.parse_args()
    try:
        train(args.config, args.resume)
    except SystemExit:
        raise
    except BaseException as exc:
        text = str(exc) or type(exc).__name__
        if "out of memory" in text.lower():
            text = "显存不够。关掉其他占显卡的程序后从断点继续。"
        try:
            cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
            log_status(cfg.get("output_dir", "."), "failed", text)
        except Exception:
            pass
        raise


if __name__ == "__main__":
    main()
`

export const NOVEL_CPT_SCRIPT = String.raw`"""MoE 小说领域续训 CPT（train-novel 规范）：Unsloth bf16 LoRA，按 token 切成 seq 长度片段。"""
from __future__ import annotations

import argparse
import dataclasses
import json
import time
from pathlib import Path

OWN_KEYS = {
    "model_name", "max_seq_length", "load_in_4bit", "load_in_16bit", "lora_rank", "lora_alpha",
    "lora_dropout", "lora_target_modules", "use_rslora", "books_file", "early_stopping_patience",
}
CPT_KEYS = OWN_KEYS
SFT_DEFAULTS = {
    "optim": "adamw_8bit",
    "max_grad_norm": 1.0,
    "per_device_eval_batch_size": 1,
    "dataset_num_proc": 1,
    "dataloader_num_workers": 0,
    "report_to": "none",
}
ALLOWED_MODELS = {"unsloth/Qwen3.5-4B", "unsloth/Qwen3.5-9B"}


def log_status(output_dir, state, detail, **extra):
    payload = {"state": state, "detail": detail, "updated": time.time()}
    payload.update(extra)
    try:
        out = Path(output_dir)
        out.mkdir(parents=True, exist_ok=True)
        (out / "run_status.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    except OSError:
        pass


def sft_overrides(cfg, own=CPT_KEYS):
    from trl import SFTConfig

    known = {field.name for field in dataclasses.fields(SFTConfig)}
    passthrough = {key: value for key, value in cfg.items() if key not in own}
    if "warmup_ratio" in passthrough:
        passthrough.setdefault("warmup_steps", passthrough.pop("warmup_ratio"))
    unknown = sorted(set(passthrough) - known)
    if unknown:
        raise SystemExit("配置里有 SFTConfig 不认识的字段：" + "、".join(unknown))
    if (passthrough.get("max_steps") or 0) <= 0:
        passthrough["max_steps"] = -1
    return {**SFT_DEFAULTS, **passthrough}


def attach_metrics(trainer, path):
    from transformers import TrainerCallback

    class JsonlLogCallback(TrainerCallback):
        def on_log(self, args, state, control, logs=None, **kwargs):
            if not logs:
                return
            row = {"step": int(state.global_step), "epoch": state.epoch, "time": time.time()}
            for key, value in logs.items():
                if isinstance(value, (int, float)) and key != "epoch":
                    row[key] = value
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(row, ensure_ascii=False) + "\n")

    trainer.add_callback(JsonlLogCallback())


def text_tokenizer(tokenizer):
    inner = getattr(tokenizer, "tokenizer", None)
    if inner is not None and hasattr(inner, "apply_chat_template"):
        return inner
    return tokenizer


def load_books(path):
    books = []
    with Path(path).open(encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if line:
                books.append(json.loads(line))
    return books


def chunk_book(text, tokenizer, max_seq_length):
    token_ids = tokenizer.encode(text, add_special_tokens=False)
    if tokenizer.eos_token_id is not None:
        token_ids.append(tokenizer.eos_token_id)
    chunks = []
    for start in range(0, len(token_ids), max_seq_length):
        piece = token_ids[start:start + max_seq_length]
        if len(piece) < 128:
            continue
        chunks.append(tokenizer.decode(piece, skip_special_tokens=False))
    return chunks


def train(config_path, resume):
    import torch
    from unsloth import FastLanguageModel
    from datasets import Dataset
    from trl import SFTConfig, SFTTrainer

    cfg = json.loads(Path(config_path).read_text(encoding="utf-8"))
    books_path = Path(cfg["books_file"])
    output_dir = Path(cfg["output_dir"])
    output_dir.mkdir(parents=True, exist_ok=True)
    if not books_path.exists():
        raise SystemExit("找不到 %s" % books_path)
    if cfg.get("model_name") not in ALLOWED_MODELS:
        raise SystemExit("只支持 " + "、".join(sorted(ALLOWED_MODELS)))
    if cfg.get("load_in_4bit") or not cfg.get("load_in_16bit", True):
        raise SystemExit("Qwen3.5 使用 bf16 LoRA，不要改回 4bit QLoRA。")
    books = load_books(books_path)
    if not books:
        raise SystemExit("books.jsonl 是空的。")
    overrides = sft_overrides(cfg)
    log_status(output_dir, "running", "正在加载模型或训练")
    use_bf16 = torch.cuda.is_bf16_supported()
    print("CPT 模型 %s  书 %d 本" % (cfg["model_name"], len(books)), flush=True)
    model, tokenizer = FastLanguageModel.from_pretrained(
        model_name=cfg["model_name"],
        max_seq_length=cfg["max_seq_length"],
        load_in_4bit=False,
        load_in_16bit=True,
        dtype=None,
    )
    model = FastLanguageModel.get_peft_model(
        model,
        r=cfg["lora_rank"],
        target_modules=cfg.get("lora_target_modules"),
        finetune_vision_layers=False,
        finetune_language_layers=True,
        finetune_attention_modules=True,
        finetune_mlp_modules=True,
        lora_alpha=cfg["lora_alpha"],
        lora_dropout=cfg["lora_dropout"],
        bias="none",
        use_gradient_checkpointing="unsloth",
        random_state=cfg["seed"],
        use_rslora=cfg.get("use_rslora", False),
        loftq_config=None,
    )
    model.print_trainable_parameters()
    text_tok = text_tokenizer(tokenizer)

    train_texts = []
    eval_texts = []
    for book in books:
        chunks = chunk_book(book["text"], text_tok, cfg["max_seq_length"])
        if len(chunks) >= 8:
            train_texts.extend(chunks[:-1])
            eval_texts.append(chunks[-1])
        else:
            train_texts.extend(chunks)
        print("%s  %d 段" % (book["book"], len(chunks)), flush=True)
    if not train_texts:
        raise SystemExit("切不出 CPT 片段。")

    train_ds = Dataset.from_list([{"text": text} for text in train_texts])
    eval_ds = Dataset.from_list([{"text": text} for text in eval_texts]) if eval_texts else None
    print("CPT 训练片段 %d  验证片段 %d" % (len(train_texts), len(eval_texts)), flush=True)

    args = SFTConfig(
        **{
            **overrides,
            "output_dir": str(output_dir),
            "dataset_text_field": "text",
            "max_length": cfg["max_seq_length"],
            "packing": False,
            "eval_strategy": "epoch" if eval_ds is not None else "no",
            "save_strategy": "epoch",
            "bf16": use_bf16,
            "fp16": not use_bf16,
        }
    )
    trainer = SFTTrainer(model=model, args=args, train_dataset=train_ds, eval_dataset=eval_ds, processing_class=tokenizer)
    attach_metrics(trainer, output_dir / "metrics.jsonl")
    trainer.train(resume_from_checkpoint=resume)
    adapter_dir = output_dir / "lora"
    model.save_pretrained(str(adapter_dir))
    tokenizer.save_pretrained(str(adapter_dir))
    print("CPT LoRA 已保存到 %s" % adapter_dir, flush=True)
    log_status(output_dir, "done", "CPT LoRA 已保存")


def main():
    parser = argparse.ArgumentParser(description="MoE 小说领域续训 CPT（Unsloth bf16 LoRA）")
    parser.add_argument("--config", required=True)
    parser.add_argument("--resume", default=None)
    args = parser.parse_args()
    try:
        train(args.config, args.resume)
    except SystemExit:
        raise
    except BaseException as exc:
        text = str(exc) or type(exc).__name__
        if "out of memory" in text.lower():
            text = "显存不够。关掉其他占显卡的程序后从断点继续。"
        try:
            cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
            log_status(cfg.get("output_dir", "."), "failed", text)
        except Exception:
            pass
        raise


if __name__ == "__main__":
    main()
`
