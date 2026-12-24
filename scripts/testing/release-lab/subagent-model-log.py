import json, os, time
from litellm.integrations.custom_logger import CustomLogger

# One line per model request: which name was asked, which answered, how it ended. No text, no key.
class ModelLog(CustomLogger):
    def _write(self, kwargs, response, status, start, end):
        params = kwargs.get("litellm_params") or {}
        usage = getattr(response, "usage", None)
        line = {
            "at": round(time.time(), 3),
            "model": (params.get("metadata") or {}).get("model_group") or kwargs.get("model"),
            "status": status,
            "seconds": round((end - start).total_seconds(), 2),
            "in": getattr(usage, "prompt_tokens", None),
            "out": getattr(usage, "completion_tokens", None),
        }
        with open(os.environ["MODEL_LOG"], "a", encoding="utf-8") as out:
            out.write(json.dumps(line) + "\n")

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time):
        self._write(kwargs, response_obj, "ok", start_time, end_time)

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time):
        self._write(kwargs, response_obj, "failed", start_time, end_time)

model_log = ModelLog()
