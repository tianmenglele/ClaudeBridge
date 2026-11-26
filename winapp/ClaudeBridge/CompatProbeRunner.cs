using System.Text;
using System.Text.Json;
namespace ClaudeBridge;
static class CompatProbeRunner
{
    public static int Run(AppPaths paths)
    {
        var svc = new ServiceManager(paths);
        var st = svc.ReadStatus();
        var ready = svc.IsReady(st);
        var probe = svc.ProbeRequiredAssets(st);
        var obj = new Dictionary<string, object?>
        {
            ["ok"] = probe.Ok,
            ["ready"] = ready,
            ["uiUrl"] = st.UiUrl,
            ["summary"] = probe.Summary,
            ["failures"] = probe.Failures,
            ["assetProto"] = probe.PlatformAssetProto,
            ["uiAssetsVersion"] = probe.PlatformUiAssetsVersion,
            ["requiredAssetProto"] = ServiceManager.RequiredAssetProto,
            ["note"] = "Read-only probe; does not stop services"
        };
        var json = JsonSerializer.Serialize(obj, new JsonSerializerOptions { WriteIndented = true });
        try { Console.OutputEncoding = Encoding.UTF8; Console.WriteLine(json); } catch { Console.WriteLine(json); }
        return probe.Ok ? 0 : 2;
    }
}
