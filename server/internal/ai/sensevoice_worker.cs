using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

class SenseVoiceWorker {
  const string DLL = "sherpa-onnx-c-api.dll";

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool SetDllDirectory(string lpPathName);

  [StructLayout(LayoutKind.Sequential)]
  struct FeatureConfig { public int sample_rate; public int feature_dim; }

  [StructLayout(LayoutKind.Sequential)]
  struct TransducerModelConfig { public IntPtr encoder, decoder, joiner; }
  [StructLayout(LayoutKind.Sequential)]
  struct ParaformerModelConfig { public IntPtr model; }
  [StructLayout(LayoutKind.Sequential)]
  struct NemoCtcModelConfig { public IntPtr model; }
  [StructLayout(LayoutKind.Sequential)]
  struct WhisperModelConfig { public IntPtr encoder, decoder, language, task; public int tail_paddings, enable_token_timestamps, enable_segment_timestamps; }
  [StructLayout(LayoutKind.Sequential)]
  struct CanaryModelConfig { public IntPtr encoder, decoder, src_lang, tgt_lang; public int use_pnc; }
  [StructLayout(LayoutKind.Sequential)]
  struct CohereTranscribeModelConfig { public IntPtr encoder, decoder, language; public int use_punct, use_itn; }
  [StructLayout(LayoutKind.Sequential)]
  struct FireRedAsrModelConfig { public IntPtr encoder, decoder; }
  [StructLayout(LayoutKind.Sequential)]
  struct FireRedAsrCtcModelConfig { public IntPtr model; }
  [StructLayout(LayoutKind.Sequential)]
  struct W2vBertCtcModelConfig { public IntPtr model; }
  [StructLayout(LayoutKind.Sequential)]
  struct MoonshineModelConfig { public IntPtr preprocessor, encoder, uncached_decoder, cached_decoder, merged_decoder; }
  [StructLayout(LayoutKind.Sequential)]
  struct TdnnModelConfig { public IntPtr model; }
  [StructLayout(LayoutKind.Sequential)]
  struct OfflineLMConfig { public IntPtr model; public float scale; }
  [StructLayout(LayoutKind.Sequential)]
  struct SenseVoiceModelConfig { public IntPtr model, language; public int use_itn; }
  [StructLayout(LayoutKind.Sequential)]
  struct DolphinModelConfig { public IntPtr model; }
  [StructLayout(LayoutKind.Sequential)]
  struct ZipformerCtcModelConfig { public IntPtr model; }
  [StructLayout(LayoutKind.Sequential)]
  struct WenetCtcModelConfig { public IntPtr model; }
  [StructLayout(LayoutKind.Sequential)]
  struct OmnilingualAsrCtcModelConfig { public IntPtr model; }
  [StructLayout(LayoutKind.Sequential)]
  struct FunAsrNanoModelConfig {
    public IntPtr encoder_adaptor, llm, embedding, tokenizer, system_prompt, user_prompt;
    public int max_new_tokens;
    public float temperature, top_p;
    public int seed;
    public IntPtr language;
    public int itn;
    public IntPtr hotwords;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct Qwen3AsrModelConfig {
    public IntPtr conv_frontend, encoder, decoder, tokenizer;
    public int max_total_len, max_new_tokens;
    public float temperature, top_p;
    public int seed;
    public IntPtr hotwords;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct MedAsrCtcModelConfig { public IntPtr model; }
  [StructLayout(LayoutKind.Sequential)]
  struct KaldiModelConfig { public IntPtr model_dir; }

  [StructLayout(LayoutKind.Sequential)]
  struct OfflineModelConfig {
    public TransducerModelConfig transducer;
    public ParaformerModelConfig paraformer;
    public NemoCtcModelConfig nemo_ctc;
    public WhisperModelConfig whisper;
    public TdnnModelConfig tdnn;
    public IntPtr tokens;
    public int num_threads;
    public int debug;
    public IntPtr provider;
    public IntPtr model_type;
    public IntPtr modeling_unit;
    public IntPtr bpe_vocab;
    public IntPtr telespeech_ctc;
    public SenseVoiceModelConfig sense_voice;
    public MoonshineModelConfig moonshine;
    public FireRedAsrModelConfig fire_red_asr;
    public DolphinModelConfig dolphin;
    public ZipformerCtcModelConfig zipformer_ctc;
    public CanaryModelConfig canary;
    public WenetCtcModelConfig wenet_ctc;
    public OmnilingualAsrCtcModelConfig omnilingual;
    public MedAsrCtcModelConfig medasr;
    public FunAsrNanoModelConfig funasr_nano;
    public FireRedAsrCtcModelConfig fire_red_asr_ctc;
    public Qwen3AsrModelConfig qwen3_asr;
    public CohereTranscribeModelConfig cohere_transcribe;
    public W2vBertCtcModelConfig w2v_bert_ctc;
    public KaldiModelConfig kaldi;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct HomophoneReplacerConfig { public IntPtr dict_dir, lexicon, rule_fsts; }
  [StructLayout(LayoutKind.Sequential)]
  struct CtcFstDecoderConfig { public IntPtr graph; public int max_active; }

  [StructLayout(LayoutKind.Sequential)]
  struct OfflineRecognizerConfig {
    public FeatureConfig feat_config;
    public OfflineModelConfig model_config;
    public OfflineLMConfig lm_config;
    public IntPtr decoding_method;
    public int max_active_paths;
    public IntPtr hotwords_file;
    public float hotwords_score;
    public IntPtr rule_fsts;
    public IntPtr rule_fars;
    public float blank_penalty;
    public HomophoneReplacerConfig hr;
    public CtcFstDecoderConfig ctc_fst_decoder_config;
  }

  [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)]
  static extern IntPtr SherpaOnnxCreateOfflineRecognizer(IntPtr config);
  [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)]
  static extern void SherpaOnnxDestroyOfflineRecognizer(IntPtr recognizer);
  [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)]
  static extern IntPtr SherpaOnnxCreateOfflineStream(IntPtr recognizer);
  [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)]
  static extern void SherpaOnnxDestroyOfflineStream(IntPtr stream);
  [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)]
  static extern void SherpaOnnxAcceptWaveformOffline(IntPtr stream, int sampleRate, IntPtr samples, int n);
  [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)]
  static extern void SherpaOnnxDecodeOfflineStream(IntPtr recognizer, IntPtr stream);
  [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)]
  static extern IntPtr SherpaOnnxGetOfflineStreamResult(IntPtr stream);
  [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)]
  static extern void SherpaOnnxDestroyOfflineRecognizerResult(IntPtr result);

  static List<IntPtr> allocs = new List<IntPtr>();

  static IntPtr Utf8(string s) {
    byte[] b = Encoding.UTF8.GetBytes(s);
    IntPtr p = Marshal.AllocHGlobal(b.Length + 1);
    Marshal.Copy(b, 0, p, b.Length);
    Marshal.WriteByte(p, b.Length, 0);
    allocs.Add(p);
    return p;
  }

  static string ReadUtf8(IntPtr p) {
    if (p == IntPtr.Zero) return "";
    int len = 0;
    while (Marshal.ReadByte(p, len) != 0) len++;
    byte[] b = new byte[len];
    Marshal.Copy(p, b, 0, len);
    return Encoding.UTF8.GetString(b);
  }

  static string Esc(string s) {
    if (s == null) return "";
    var sb = new StringBuilder();
    foreach (char c in s) {
      if (c == '\\') sb.Append("\\\\");
      else if (c == '"') sb.Append("\\\"");
      else if (c == '\n') sb.Append("\\n");
      else if (c == '\r') sb.Append("\\r");
      else if (c == '\t') sb.Append("\\t");
      else if (c < 32) sb.Append(' ');
      else sb.Append(c);
    }
    return sb.ToString();
  }

  static float[] ReadWav(string path, out int sampleRate) {
    sampleRate = 16000;
    byte[] data = File.ReadAllBytes(path);
    if (data.Length < 44 || Encoding.ASCII.GetString(data, 0, 4) != "RIFF" || Encoding.ASCII.GetString(data, 8, 4) != "WAVE")
      throw new Exception("invalid wav");
    int channels = 1, bits = 16, format = 1;
    int pos = 12;
    int pcmStart = -1, pcmLen = 0;
    while (pos + 8 <= data.Length) {
      string id = Encoding.ASCII.GetString(data, pos, 4);
      int size = BitConverter.ToInt32(data, pos + 4);
      int start = pos + 8;
      if (size < 0 || start > data.Length) break;
      int end = Math.Min(data.Length, start + size);
      if (id == "fmt " && end - start >= 16) {
        format = BitConverter.ToInt16(data, start);
        channels = BitConverter.ToInt16(data, start + 2);
        sampleRate = BitConverter.ToInt32(data, start + 4);
        bits = BitConverter.ToInt16(data, start + 14);
      } else if (id == "data") {
        pcmStart = start; pcmLen = end - start; break;
      }
      pos = end + (size % 2);
    }
    if (format != 1 || bits != 16 || pcmStart < 0 || channels < 1) throw new Exception("unsupported wav format");
    int frames = pcmLen / (2 * channels);
    float[] samples = new float[frames];
    int off = pcmStart;
    for (int i = 0; i < frames; i++) {
      float sum = 0;
      for (int ch = 0; ch < channels; ch++) {
        short v = BitConverter.ToInt16(data, off);
        off += 2;
        sum += v / 32768f;
      }
      samples[i] = sum / channels;
    }
    return samples;
  }

  static int Main(string[] args) {
    try {
      Console.InputEncoding = new UTF8Encoding(false);
      Console.OutputEncoding = new UTF8Encoding(false);
      string runtime = "", tokens = "", model = "", language = "zh", decoding = "greedy_search";
      int threads = 4;
      foreach (string a in args) {
        if (a.StartsWith("--runtime=")) runtime = a.Substring(10);
        else if (a.StartsWith("--tokens=")) tokens = a.Substring(9);
        else if (a.StartsWith("--model=")) model = a.Substring(8);
        else if (a.StartsWith("--language=")) language = a.Substring(11);
        else if (a.StartsWith("--threads=")) int.TryParse(a.Substring(10), out threads);
        else if (a.StartsWith("--decoding=")) decoding = a.Substring(11);
      }
      if (runtime != "") {
        SetDllDirectory(runtime);
        Environment.CurrentDirectory = runtime;
      }
      var cfg = new OfflineRecognizerConfig();
      cfg.feat_config.sample_rate = 16000;
      cfg.feat_config.feature_dim = 80;
      cfg.model_config.tokens = Utf8(tokens);
      cfg.model_config.num_threads = threads;
      cfg.model_config.debug = 0;
      cfg.model_config.provider = Utf8("cpu");
      cfg.model_config.sense_voice.model = Utf8(model);
      cfg.model_config.sense_voice.language = Utf8(language);
      cfg.model_config.sense_voice.use_itn = 1;
      cfg.decoding_method = Utf8(decoding);
      IntPtr cfgPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(OfflineRecognizerConfig)));
      Marshal.StructureToPtr(cfg, cfgPtr, false);
      IntPtr rec = SherpaOnnxCreateOfflineRecognizer(cfgPtr);
      if (rec == IntPtr.Zero) {
        Console.Error.WriteLine("failed to create recognizer");
        return 2;
      }
      Console.Out.WriteLine("{\"ready\":true}");
      Console.Out.Flush();
      string line;
      while ((line = Console.In.ReadLine()) != null) {
        string path = line.Trim();
        if (path == "") continue;
        if (path == "__exit__") break;
        try {
          int sr;
          float[] samples = ReadWav(path, out sr);
          IntPtr stream = SherpaOnnxCreateOfflineStream(rec);
          GCHandle handle = GCHandle.Alloc(samples, GCHandleType.Pinned);
          try {
            SherpaOnnxAcceptWaveformOffline(stream, sr, handle.AddrOfPinnedObject(), samples.Length);
          } finally {
            handle.Free();
          }
          SherpaOnnxDecodeOfflineStream(rec, stream);
          IntPtr res = SherpaOnnxGetOfflineStreamResult(stream);
          string text = "";
          if (res != IntPtr.Zero) {
            text = ReadUtf8(Marshal.ReadIntPtr(res));
            SherpaOnnxDestroyOfflineRecognizerResult(res);
          }
          SherpaOnnxDestroyOfflineStream(stream);
          Console.Out.WriteLine("{\"ok\":true,\"text\":\"" + Esc(text) + "\"}");
          Console.Out.Flush();
        } catch (Exception ex) {
          Console.Out.WriteLine("{\"ok\":false,\"error\":\"" + Esc(ex.Message) + "\"}");
          Console.Out.Flush();
        }
      }
      SherpaOnnxDestroyOfflineRecognizer(rec);
      return 0;
    } catch (Exception ex) {
      Console.Error.WriteLine(ex.ToString());
      return 1;
    }
  }
}
