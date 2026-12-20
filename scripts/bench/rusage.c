// Per-process work that doesn't depend on clock speed or core type: instructions retired, cycles and
// energy, from the kernel's own accounting (proc_pid_rusage, no root needed for your own processes).
//   cc -O2 -o rusage rusage.c && ./rusage <pid> [pid...]
// One line per pid: pid user_ns system_ns instructions cycles energy_nj
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <mach/mach_time.h>

int main(int argc, char **argv) {
  mach_timebase_info_data_t tb; mach_timebase_info(&tb);
  for (int i = 1; i < argc; i++) {
    int pid = atoi(argv[i]);
    struct rusage_info_v6 ri;
    if (proc_pid_rusage(pid, RUSAGE_INFO_V6, (rusage_info_t *)&ri) != 0) { printf("%d err\n", pid); continue; }
    printf("%d %llu %llu %llu %llu %llu\n", pid,
      ri.ri_user_time * tb.numer / tb.denom, ri.ri_system_time * tb.numer / tb.denom,
      ri.ri_instructions, ri.ri_cycles, ri.ri_energy_nj);
  }
  return 0;
}
