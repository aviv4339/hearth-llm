// Stands in for nvidia-smi.exe on test machines without a GPU: two 16 GB cards.
static class P {
  static int Main(string[] args) {
    string a = string.Join(" ", args);
    string line = "Simulated RTX, 580.10, 1000, 16376, 1, 40, 20, 320, 30, P8";
    if (a.Contains("query-gpu=driver_version")) line = "580.10";
    else if (a.Contains("query-gpu=memory.total")) line = "16376";
    System.Console.WriteLine(line);
    System.Console.WriteLine(line);
    return 0;
  }
}
