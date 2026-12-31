/*
 * Persistent Linux SenseVoice worker for etone.
 *
 * Protocol (line-oriented, UTF-8):
 *   stdin : absolute path to a 16 kHz PCM16 WAV file, one per line
 *           "__exit__" closes the worker
 *   stdout: {"ready":true}
 *           {"ok":true,"text":"..."}
 *           {"ok":false,"error":"..."}
 *
 * The recognizer and model stay loaded across requests, matching the Windows
 * C# worker behaviour used in local development.
 */
#include <ctype.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "sherpa-onnx/c-api/c-api.h"

#define MAX_PATH_LEN 4096

static uint16_t rd16(const unsigned char *p) {
  return (uint16_t)(p[0] | ((uint16_t)p[1] << 8));
}

static uint32_t rd32(const unsigned char *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) |
         ((uint32_t)p[3] << 24);
}

static void print_json_string(const char *s) {
  putchar('"');
  if (s) {
    for (const unsigned char *p = (const unsigned char *)s; *p; ++p) {
      unsigned char c = *p;
      switch (c) {
        case '\\':
          fputs("\\\\", stdout);
          break;
        case '"':
          fputs("\\\"", stdout);
          break;
        case '\n':
          fputs("\\n", stdout);
          break;
        case '\r':
          fputs("\\r", stdout);
          break;
        case '\t':
          fputs("\\t", stdout);
          break;
        default:
          if (c < 0x20) {
            putchar(' ');
          } else {
            putchar((int)c);
          }
          break;
      }
    }
  }
  putchar('"');
}

static void print_error(const char *msg) {
  fputs("{\"ok\":false,\"error\":", stdout);
  print_json_string(msg);
  fputs("}\n", stdout);
  fflush(stdout);
}

static int read_wav(const char *path, float **out_samples, int *out_rate,
                    int *out_count, char *err, size_t err_len) {
  FILE *f = fopen(path, "rb");
  if (!f) {
    snprintf(err, err_len, "cannot open wav file");
    return 0;
  }
  fseek(f, 0, SEEK_END);
  long file_size = ftell(f);
  fseek(f, 0, SEEK_SET);
  if (file_size < 44 || file_size > (256L * 1024L * 1024L)) {
    fclose(f);
    snprintf(err, err_len, "invalid wav file size");
    return 0;
  }
  unsigned char *data = (unsigned char *)malloc((size_t)file_size);
  if (!data) {
    fclose(f);
    snprintf(err, err_len, "out of memory reading wav");
    return 0;
  }
  size_t got = fread(data, 1, (size_t)file_size, f);
  fclose(f);
  if (got < 44 || memcmp(data, "RIFF", 4) != 0 || memcmp(data + 8, "WAVE", 4) != 0) {
    free(data);
    snprintf(err, err_len, "invalid wav header");
    return 0;
  }

  int format = 0, channels = 0, sample_rate = 0, bits = 0;
  const unsigned char *pcm = NULL;
  size_t pcm_len = 0;
  size_t pos = 12;
  while (pos + 8 <= got) {
    const unsigned char *chunk = data + pos;
    uint32_t chunk_size = rd32(chunk + 4);
    size_t body = pos + 8;
    if (body + chunk_size > got) {
      chunk_size = (uint32_t)(got - body);
    }
    if (memcmp(chunk, "fmt ", 4) == 0 && chunk_size >= 16) {
      format = (int)rd16(data + body);
      channels = (int)rd16(data + body + 2);
      sample_rate = (int)rd32(data + body + 4);
      bits = (int)rd16(data + body + 14);
    } else if (memcmp(chunk, "data", 4) == 0) {
      pcm = data + body;
      pcm_len = chunk_size;
      break;
    }
    pos = body + chunk_size + (chunk_size & 1u);
  }
  if (!pcm || format != 1 || bits != 16 || channels < 1 || channels > 8 ||
      sample_rate <= 0) {
    free(data);
    snprintf(err, err_len, "unsupported wav format");
    return 0;
  }
  size_t frames = pcm_len / (size_t)(2 * channels);
  if (frames == 0) {
    free(data);
    snprintf(err, err_len, "empty wav data");
    return 0;
  }
  float *samples = (float *)malloc(frames * sizeof(float));
  if (!samples) {
    free(data);
    snprintf(err, err_len, "out of memory for samples");
    return 0;
  }
  const unsigned char *src = pcm;
  for (size_t i = 0; i < frames; ++i) {
    float sum = 0.0f;
    for (int c = 0; c < channels; ++c) {
      int16_t v = (int16_t)rd16(src);
      src += 2;
      sum += ((float)v) / 32768.0f;
    }
    samples[i] = sum / (float)channels;
  }
  free(data);
  *out_samples = samples;
  *out_rate = sample_rate;
  *out_count = (int)frames;
  return 1;
}

int main(int argc, char **argv) {
  const char *tokens = "";
  const char *model = "";
  const char *language = "zh";
  const char *decoding = "greedy_search";
  int threads = 4;

  for (int i = 1; i < argc; ++i) {
    const char *a = argv[i];
    if (strncmp(a, "--runtime=", 10) == 0) {
      /* Runtime libraries are resolved via RPATH/LD_LIBRARY_PATH. */
    } else if (strncmp(a, "--tokens=", 9) == 0) {
      tokens = a + 9;
    } else if (strncmp(a, "--model=", 8) == 0) {
      model = a + 8;
    } else if (strncmp(a, "--language=", 11) == 0) {
      language = a + 11;
    } else if (strncmp(a, "--threads=", 10) == 0) {
      threads = atoi(a + 10);
      if (threads <= 0) threads = 4;
      if (threads > 16) threads = 16;
    } else if (strncmp(a, "--decoding=", 11) == 0) {
      decoding = a + 11;
    }
  }
  if (!tokens[0] || !model[0]) {
    fprintf(stderr, "missing --tokens or --model\n");
    return 2;
  }

  SherpaOnnxOfflineRecognizerConfig config;
  memset(&config, 0, sizeof(config));
  config.feat_config.sample_rate = 16000;
  config.feat_config.feature_dim = 80;
  config.model_config.tokens = tokens;
  config.model_config.num_threads = threads;
  config.model_config.debug = 0;
  config.model_config.provider = "cpu";
  config.model_config.sense_voice.model = model;
  config.model_config.sense_voice.language = language;
  config.model_config.sense_voice.use_itn = 1;
  config.decoding_method = decoding;

  const SherpaOnnxOfflineRecognizer *recognizer =
      SherpaOnnxCreateOfflineRecognizer(&config);
  if (!recognizer) {
    fprintf(stderr, "failed to create recognizer\n");
    return 2;
  }

  fputs("{\"ready\":true}\n", stdout);
  fflush(stdout);

  char line[MAX_PATH_LEN];
  while (fgets(line, sizeof(line), stdin)) {
    size_t len = strlen(line);
    while (len > 0 && (line[len - 1] == '\n' || line[len - 1] == '\r')) {
      line[--len] = '\0';
    }
    if (len == 0) continue;
    if (strcmp(line, "__exit__") == 0) break;

    float *samples = NULL;
    int rate = 0;
    int count = 0;
    char err[256];
    err[0] = '\0';
    if (!read_wav(line, &samples, &rate, &count, err, sizeof(err))) {
      print_error(err[0] ? err : "invalid wav");
      continue;
    }
    const SherpaOnnxOfflineStream *stream =
        SherpaOnnxCreateOfflineStream(recognizer);
    if (!stream) {
      free(samples);
      print_error("failed to create offline stream");
      continue;
    }
    SherpaOnnxAcceptWaveformOffline(stream, rate, samples, count);
    free(samples);
    SherpaOnnxDecodeOfflineStream(recognizer, stream);
    const SherpaOnnxOfflineRecognizerResult *result =
        SherpaOnnxGetOfflineStreamResult(stream);
    const char *text = (result && result->text) ? result->text : "";
    fputs("{\"ok\":true,\"text\":", stdout);
    print_json_string(text);
    fputs("}\n", stdout);
    fflush(stdout);
    if (result) SherpaOnnxDestroyOfflineRecognizerResult(result);
    SherpaOnnxDestroyOfflineStream(stream);
  }

  SherpaOnnxDestroyOfflineRecognizer(recognizer);
  return 0;
}
