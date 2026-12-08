/* Root-owned directory locks cannot be replaced by ordinary users. */
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/stdio.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>
#ifdef WORKA_TESTING
#include <limits.h>
#endif
static int matches_dir(int fd,const char *path) {
 struct stat st,actual;return fd>=0 && !fstat(fd,&st) && !lstat(path,&actual) && S_ISDIR(st.st_mode) && st.st_uid==0 && st.st_dev==actual.st_dev && st.st_ino==actual.st_ino;
}
static int open_lock_dir(const char *path) {int fd=open(path,O_RDONLY|O_NOFOLLOW);return matches_dir(fd,path)?fd:-1;}
static int try_lock(int fd,int mode) {if(!flock(fd,mode|LOCK_NB))return 1;if(errno==EWOULDBLOCK || errno==EAGAIN)return 0;return -1;}
int main(int argc,char **argv) {
#ifdef WORKA_TESTING
 const char *pidFile=getenv("WORKA_SWAP_TEST_PID_FILE");if(pidFile && *pidFile){FILE *file=fopen(pidFile,"w");if(!file)return 2;fprintf(file,"%d",getpid());fclose(file);}
#endif
 if(argc<2)return 2;
 int adopt=!strcmp(argv[1],"ADOPT"),verify=!strcmp(argv[1],"VERIFY"),exclusive=!strcmp(argv[1],"EX"),candidate=!strcmp(argv[1],"CANDIDATE"),shared=!strcmp(argv[1],"SH");
 if(!adopt && !verify && !exclusive && !candidate && !shared)return 2;
 if((exclusive && argc!=4) || (!exclusive && argc!=2))return 2;
#if defined(WORKA_TESTING) && defined(WORKA_TEST_GATE) && defined(WORKA_TEST_LIFE)
 const char *gatePath=WORKA_TEST_GATE,*lifePath=WORKA_TEST_LIFE;
#else
 const char *gatePath="/Users",*lifePath="/Users/Shared";
#endif
 int gate=(adopt || verify)?3:open_lock_dir(gatePath),life=(adopt || verify)?4:open_lock_dir(lifePath);
 if(!matches_dir(gate,gatePath) || !matches_dir(life,lifePath))return 2;
 if(adopt || verify) {
  if(try_lock(gate,LOCK_EX)!=1 || try_lock(life,LOCK_EX)!=1 || (adopt && flock(life,LOCK_SH)))return 2;
 } else if(!candidate) {
  int result=try_lock(gate,exclusive?LOCK_EX:LOCK_SH);
  if(result<=0){if(!result)dprintf(STDOUT_FILENO,"BUSY\n");return result?2:75;}
 }
 if(!exclusive && !adopt && !verify) {
  int result=try_lock(life,LOCK_SH);
  if(result<=0){if(!result)dprintf(STDOUT_FILENO,"BUSY\n");return result?2:75;}
  if(!candidate)flock(gate,LOCK_UN);
 }
 if(dprintf(STDOUT_FILENO,"READY\n")<0)return 2;
 char command[256];pid_t child=-1;int child_done=0;
 while(fgets(command,sizeof(command),stdin)) {
  if(!strcmp(command,"Q\n"))return 0;
  if(!strcmp(command,"A\n") && exclusive) {
   int result=try_lock(life,LOCK_EX);if(result<0)return 2;
   if(dprintf(STDOUT_FILENO,result?"OK\n":"BUSY\n")<0)return 2;continue;
  }
  if(!strcmp(command,"D\n") && exclusive) {if(flock(life,LOCK_SH))return 2;if(dprintf(STDOUT_FILENO,"OK\n")<0)return 2;continue;}
  if(!strcmp(command,"S\n") && exclusive) {
   if(try_lock(life,LOCK_EX)!=1)return 2;
#ifdef WORKA_TESTING
   const char *prefix=getenv("WORKA_SWAP_TEST_PAUSE");
   if(prefix && *prefix) {char ready[PATH_MAX],next[PATH_MAX];if(snprintf(ready,sizeof(ready),"%s.ready",prefix)>=(int)sizeof(ready) || snprintf(next,sizeof(next),"%s.continue",prefix)>=(int)sizeof(next))return 2;int signal=open(ready,O_CREAT|O_WRONLY|O_TRUNC,0600);if(signal<0)return 2;close(signal);while(access(next,F_OK)!=0)usleep(10000);}
#endif
   if(renamex_np(argv[2],argv[3],RENAME_SWAP)!=0){dprintf(STDOUT_FILENO,"ERROR\n");return 1;}
   if(dprintf(STDOUT_FILENO,"OK\n")<0)return 2;continue;
  }
  if(!strncmp(command,"L ",2) && exclusive && child<0) {
   char token[65], extra; if(sscanf(command+2,"%64[0-9a-f]%c",token,&extra)!=2 || strlen(token)!=64 || extra!='\n')return 2;
   char executable[4096],gateText[32],lifeText[32];
   if(snprintf(executable,sizeof(executable),"%s/Contents/MacOS/Worka",argv[2])>=(int)sizeof(executable))return 2;
   snprintf(gateText,sizeof(gateText),"%d",gate);snprintf(lifeText,sizeof(lifeText),"%d",life);
   child=fork();if(child<0)return 2;
   if(!child) {
    int nullfd=open("/dev/null",O_RDWR);if(nullfd<0)_exit(127);
    dup2(nullfd,STDIN_FILENO);dup2(nullfd,STDOUT_FILENO);dup2(nullfd,STDERR_FILENO);if(nullfd>2)close(nullfd);
    setenv("WORKA_UPDATE_CANDIDATE_TOKEN",token,1);setenv("WORKA_UPDATE_GATE_FD",gateText,1);setenv("WORKA_UPDATE_LIFE_FD",lifeText,1);
    unsetenv("ELECTRON_RUN_AS_NODE");unsetenv("NODE_CHANNEL_FD");unsetenv("NODE_CHANNEL_SERIALIZATION_MODE");
    execl(executable,executable,(char *)NULL);_exit(127);
   }
   if(dprintf(STDOUT_FILENO,"PID %d\n",child)<0)return 2;continue;
  }
  if((!strcmp(command,"P\n") || !strcmp(command,"T\n")) && exclusive && child>0) {
   if(!child_done){int result=waitpid(child,NULL,WNOHANG);if(result==child || (result<0 && errno==ECHILD))child_done=1;else if(result<0)return 2;}
   if(!child_done && command[0]=='T' && kill(child,SIGTERM) && errno!=ESRCH)return 2;
   if(dprintf(STDOUT_FILENO,child_done?"EXIT\n":"ALIVE\n")<0)return 2;continue;
  }
  return 2;
 }
 return 0;
}
