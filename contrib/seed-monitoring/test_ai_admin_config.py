#!/usr/bin/env python3
"""Tests for pcoin-approve AI config sync, pcoin-ai-report catalog/prompt, and pcoin-group-answer cfg_int."""
import importlib.machinery
import importlib.util
import json
import os
import shutil
import tempfile


def load_script(name, path):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


HERE = os.path.dirname(os.path.abspath(__file__))
ap = load_script("pcoin_approve_mod", os.path.join(HERE, "pcoin-approve"))
rep = load_script("pcoin_ai_report_mod", os.path.join(HERE, "pcoin-ai-report"))
ga = load_script("pcoin_group_answer_mod", os.path.join(HERE, "pcoin-group-answer"))

tmp = tempfile.mkdtemp(prefix="pcoin-ai-cfg-test-")
try:
    # 1. pcoin-approve: _ga_update_conf preserves secrets & comments
    conf_path = os.path.join(tmp, "group-answer.conf")
    prompt_path = os.path.join(tmp, "prompt.md")
    sync_path = os.path.join(tmp, "admin-sync.json")
    orig_conf = (
        "# PCoin group answer config\n"
        "OONA_API_URL=https://api.oonacode.oonak.ai/v1/messages\n"
        "OONA_API_KEY=sk-secret-must-stay-untouched\n"
        "OONA_MODEL=mimo-v2.6-flash\n"
        "OONA_MODEL_FALLBACK=deepseek-v4.1-flash\n"
        "ANSWER_MODE=live\n"
        "REPORTS_TOKEN=tok-secret-never-leaves-host\n"
    )
    with open(conf_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(orig_conf)
    with open(prompt_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("# Original prompt\n" + ("fact line\n" * 40))

    ap.GROUP_ANSWER_CONF = conf_path
    ap.GROUP_ANSWER_PROMPT = prompt_path
    ap.GROUP_ANSWER_SYNC = sync_path

    # Apply valid config + valid prompt + refresh
    ctl = {
        "group_answer_config": {
            "rev": "rev001",
            "models": ["gpt-6.2-sol", "deepseek-v4-pro", "qwen4-max"],
            "mode": "shadow",
            "max_per_run": 4,
            "per_hour": 12,
            "per_user_hour": 3,
            "user_cooldown": 120,
            "max_age_seconds": 14400,
            "max_tokens": 4096,
        },
        "group_answer_prompt": {
            "rev": "prev001",
            "prompt": "# Updated Prompt\r\n" + ("New verified policy line.\r\n" * 30),
        },
        "group_answer_refresh_models": {"id": "ref001"},
    }
    acks, changed, want_refresh = ap._apply_group_answer_controls(ctl)
    assert changed is True
    assert want_refresh is True
    assert acks == {"config_rev": "rev001", "prompt_rev": "prev001", "refresh_id": "ref001"}, acks

    new_conf_txt = open(conf_path, encoding="utf-8").read()
    assert "OONA_API_KEY=sk-secret-must-stay-untouched" in new_conf_txt
    assert "REPORTS_TOKEN=tok-secret-never-leaves-host" in new_conf_txt
    assert "# PCoin group answer config" in new_conf_txt
    assert "OONA_MODEL=gpt-6.2-sol" in new_conf_txt
    assert "OONA_MODEL_FALLBACK=deepseek-v4-pro, qwen4-max" in new_conf_txt
    assert "ANSWER_MODE=shadow" in new_conf_txt
    assert "ANSWER_MAX_PER_RUN=4" in new_conf_txt
    assert "ANSWER_MAX_TOKENS=4096" in new_conf_txt
    assert os.path.exists(conf_path + ".bak-admin")

    new_prompt_txt = open(prompt_path, encoding="utf-8").read()
    assert new_prompt_txt.startswith("# Updated Prompt\n")
    assert "\r" not in new_prompt_txt
    baks = [f for f in os.listdir(tmp) if f.startswith("prompt.md.bak-admin-")]
    assert len(baks) == 1, baks

    # Idempotency: re-applying same rev/id does nothing
    acks2, changed2, want_refresh2 = ap._apply_group_answer_controls(ctl)
    assert acks2 == {} and changed2 is False and want_refresh2 is False

    # Refusal: invalid model id and truncated prompt are rejected (not written) and acked with error
    bad_ctl = {
        "group_answer_config": {"rev": "rev002", "models": ["bad model!"], "mode": "live"},
        "group_answer_prompt": {"rev": "prev002", "prompt": "x" * 300 + "[TRUNCATED at 60000 chars]"},
    }
    acks3, changed3, _ = ap._apply_group_answer_controls(bad_ctl)
    assert acks3 == {"config_rev": "rev002", "prompt_rev": "prev002"}
    sync = json.load(open(sync_path, encoding="utf-8"))
    assert "invalid model id" in sync["config_error"]
    assert "truncated" in sync["prompt_error"]
    # Original valid values untouched
    assert "OONA_MODEL=gpt-6.2-sol" in open(conf_path, encoding="utf-8").read()
    assert open(prompt_path, encoding="utf-8").read().startswith("# Updated Prompt\n")
    print("  ok   pcoin-approve config/prompt atomic writes, backups, secret preservation, refusals")

    # 2. pcoin-group-answer cfg_int
    assert ga.cfg_int({"ANSWER_MAX_TOKENS": "4500"}, "ANSWER_MAX_TOKENS", 3000, 200, 16000) == 4500
    assert ga.cfg_int({"ANSWER_MAX_TOKENS": "999999"}, "ANSWER_MAX_TOKENS", 3000, 200, 16000) == 16000
    assert ga.cfg_int({"ANSWER_MAX_TOKENS": "notanint"}, "ANSWER_MAX_TOKENS", 3000, 200, 16000) == 3000
    os.environ["ANSWER_MAX_TOKENS"] = "5120"
    try:
        assert ga.cfg_int({"ANSWER_MAX_TOKENS": "4500"}, "ANSWER_MAX_TOKENS", 3000, 200, 16000) == 5120
    finally:
        del os.environ["ANSWER_MAX_TOKENS"]
    print("  ok   pcoin-group-answer cfg_int precedence and clamping")

    # 3. pcoin-ai-report: read_text cap=500000 does not truncate 130KB prompt; catalog filters non-chat
    big_p = os.path.join(tmp, "big_prompt.md")
    big_txt = "PCoin prompt line\n" * 7500  # ~135 KB
    open(big_p, "w", encoding="utf-8").write(big_txt)
    got_txt = rep.read_text(big_p)
    assert got_txt == big_txt and "[TRUNCATED at " not in got_txt

    sample_models = [
        {"id": "gpt-6.2-sol", "display_name": "GPT-6.2 Sol", "modality": "chat", "available": True},
        {"id": "deepseek-v4-pro", "display_name": "DeepSeek V4 Pro", "modality": "chat", "available": True},
        {"id": "kimi-k3.1-pro", "display_name": "Kimi K3.1 Pro", "modality": "chat", "available": False},
        {"id": "some-text-model", "display_name": "Some Text", "modality": "text", "available": True},
        {"id": "wan3.0-video", "display_name": "Wan 3.0 Video", "modality": "video", "available": False},
        {"id": "qwen-audio-3.0-tts-plus", "display_name": "Qwen TTS", "modality": "speech", "available": False},
        {"id": "whisper-1", "display_name": "Whisper", "modality": "transcription", "available": False},
        {"id": "qwen-image-3.0-pro", "display_name": "Qwen Image", "modality": "image", "available": False},
        {"id": "gemini-3.8-live", "display_name": "Gemini 3.8 Live", "modality": "realtime", "available": True},
        {"id": "omnivoice-voice-profile", "display_name": "OmniVoice", "modality": "voice", "available": True},
        {"id": "grok-4.7", "display_name": "Grok 4.7", "modality": "chat", "available": True},
    ]
    kept = [item["id"] for item in sample_models if rep._is_chat_model(item)]
    assert kept == ["gpt-6.2-sol", "deepseek-v4-pro", "kimi-k3.1-pro", "some-text-model", "grok-4.7"], kept
    print("  ok   pcoin-ai-report full 135KB prompt read and chat-only catalog filtering")

    print("ALL PYTHON AI CONFIG TESTS PASSED")
finally:
    shutil.rmtree(tmp, ignore_errors=True)
